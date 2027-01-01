//! The few Win32 calls the server needs. Declared here so the crate takes no extra dependency.

use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

type Handle = *mut c_void;

const PROCESS_TERMINATE: u32 = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_TIMEOUT: u32 = 0x102;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER: u32 = 1;
const SE_FILE_OBJECT: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[link(name = "kernel32")]
extern "system" {
    fn CloseHandle(handle: Handle) -> i32;
    fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> Handle;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn TerminateJobObject(job: Handle, code: u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn TerminateProcess(process: Handle, code: u32) -> i32;
    fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
    fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, len: *mut u32) -> i32;
    fn GetCurrentProcess() -> Handle;
    fn GetStdHandle(which: u32) -> Handle;
    fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
    fn LocalFree(mem: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(token: Handle, class: u32, info: *mut c_void, len: u32, needed: *mut u32) -> i32;
    fn ConvertSidToStringSidW(sid: *mut c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;
    fn GetSecurityDescriptorDacl(
        descriptor: *mut c_void,
        present: *mut i32,
        dacl: *mut *mut c_void,
        defaulted: *mut i32,
    ) -> i32;
    fn SetNamedSecurityInfoW(
        name: *const u16,
        kind: u32,
        info: u32,
        owner: *mut c_void,
        group: *mut c_void,
        dacl: *mut c_void,
        sacl: *mut c_void,
    ) -> u32;
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(Some(0)).collect()
}

struct Owned(Handle);

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

struct Local(*mut c_void);

impl Drop for Local {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

/// `C:\Windows\System32\<name>`, so a program planted in the working folder is never run.
pub(crate) fn system32(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .filter(|root| !root.is_empty())
        .unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(root).join("System32").join(name)
}

/// A job holding one command and everything it starts.
pub(crate) struct Job(Option<Owned>);

impl Job {
    pub(crate) fn hold(child: &std::process::Child) -> Self {
        unsafe {
            let job = CreateJobObjectW(null_mut(), std::ptr::null());
            if job.is_null() {
                return Self(None);
            }
            let job = Owned(job);
            if AssignProcessToJobObject(job.0, child.as_raw_handle() as Handle) == 0 {
                return Self(None);
            }
            Self(Some(job))
        }
    }

    pub(crate) fn kill(&self, child: &mut std::process::Child) {
        let killed = self
            .0
            .as_ref()
            .is_some_and(|job| unsafe { TerminateJobObject(job.0, 1) } != 0);
        if !killed {
            kill_tree(child.id());
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    let _ = std::process::Command::new(system32("taskkill.exe"))
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn open(pid: u32, access: u32) -> Option<Owned> {
    let handle = unsafe { OpenProcess(access, 0, pid) };
    (!handle.is_null()).then(|| Owned(handle))
}

/// The program a live process runs. `None` when it has exited or cannot be seen.
pub(crate) fn image_of(pid: u32) -> Option<PathBuf> {
    let process = open(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)?;
    if unsafe { WaitForSingleObject(process.0, 0) } != WAIT_TIMEOUT {
        return None;
    }
    let mut buf = vec![0u16; 4096];
    let mut len = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process.0, 0, buf.as_mut_ptr(), &mut len) } == 0 {
        return None;
    }
    Some(PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
}

pub(crate) fn wait_exit(pid: u32, ms: u32) -> bool {
    match open(pid, SYNCHRONIZE) {
        Some(process) => unsafe { WaitForSingleObject(process.0, ms) != WAIT_TIMEOUT },
        None => true,
    }
}

pub(crate) fn terminate(pid: u32) {
    match open(pid, PROCESS_TERMINATE | SYNCHRONIZE) {
        Some(process) => unsafe {
            TerminateProcess(process.0, 1);
            WaitForSingleObject(process.0, 5000);
        },
        None => kill_tree(pid),
    }
}

/// A long-lived child must not keep this process's SSH pipes open.
pub(crate) fn keep_std_handles() {
    const HANDLE_FLAG_INHERIT: u32 = 1;
    for which in [-10i32, -11, -12] {
        unsafe {
            let handle = GetStdHandle(which as u32);
            if !handle.is_null() && handle as isize != -1 {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

/// `S-1-5-21-…` of the user this process runs as.
pub(crate) fn user_sid() -> std::io::Result<String> {
    unsafe {
        let mut token: Handle = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let token = Owned(token);
        // u64 keeps the buffer aligned for the pointer at its start.
        let mut buf = vec![0u64; 64];
        let mut needed = 0u32;
        if GetTokenInformation(token.0, TOKEN_USER, buf.as_mut_ptr().cast(), 512, &mut needed) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let sid = *(buf.as_ptr() as *const *mut c_void);
        let mut text: *mut u16 = null_mut();
        if ConvertSidToStringSidW(sid, &mut text) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let _free = Local(text.cast());
        let mut len = 0;
        while *text.add(len) != 0 {
            len += 1;
        }
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(text, len)))
    }
}

/// Replace the folder's access list with full control for this user and SYSTEM.
/// Nothing is inherited from the parent, and everything inside inherits this.
pub(crate) fn protect_dir(dir: &Path) -> std::io::Result<()> {
    let sddl = wide(OsStr::new(&crate::ctl::private_sddl(&user_sid()?)));
    let path = wide(dir.as_os_str());
    unsafe {
        let mut descriptor: *mut c_void = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), 1, &mut descriptor, null_mut()) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let descriptor = Local(descriptor);
        let (mut present, mut defaulted, mut dacl) = (0i32, 0i32, null_mut());
        if GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut dacl, &mut defaulted) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let code = SetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            dacl,
            null_mut(),
        );
        if code != 0 {
            return Err(std::io::Error::from_raw_os_error(code as i32));
        }
    }
    Ok(())
}
