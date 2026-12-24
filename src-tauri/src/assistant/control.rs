use crate::error::Result;

#[derive(Debug, Clone, serde::Deserialize)]
pub struct ControlStep {
    pub op: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub direction: String,
}

pub fn click_score(name: &str, role: &str, target: &str) -> i32 {
    let name = name.trim().to_lowercase();
    let target = target.trim().to_lowercase();
    if name.is_empty() || target.is_empty() {
        return 0;
    }
    let mut score = if name == target {
        100
    } else if name.contains(&target) {
        70
    } else if target.contains(&name) && name.len() >= 3 {
        40
    } else {
        return 0;
    };
    if matches!(
        role,
        "AXButton" | "AXMenuItem" | "AXCheckBox" | "AXRadioButton" | "AXLink"
    ) {
        score += 5;
    }
    score
}

pub fn perform(step: &ControlStep) -> Result<String> {
    #[cfg(target_os = "macos")]
    {
        macos::perform(step)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = step;
        Err(Error::Other(
            "Computer control is only available on this Mac.".into(),
        ))
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::ptr;

    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::{CFString, CFStringRef};
    use core_graphics::event::{CGEvent, CGEventTapLocation, CGEventType, CGMouseButton};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    use core_graphics::geometry::CGPoint;

    use super::ControlStep;
    use crate::error::{Error, Result};

    const SUCCESS: i32 = 0;
    const MAX_NODES: usize = 400;
    const MAX_DEPTH: usize = 7;
    const POINT: i32 = 1;
    const SIZE: i32 = 2;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> u8;
        fn AXUIElementCreateSystemWide() -> CFTypeRef;
        fn AXUIElementCopyAttributeValue(
            element: CFTypeRef,
            attribute: CFStringRef,
            value: *mut CFTypeRef,
        ) -> i32;
        fn AXUIElementPerformAction(element: CFTypeRef, action: CFStringRef) -> i32;
        fn AXUIElementGetPid(element: CFTypeRef, pid: *mut i32) -> i32;
        fn AXValueGetValue(value: CFTypeRef, value_type: i32, out: *mut c_void) -> u8;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFArrayGetTypeID() -> usize;
        fn CFRelease(cf: CFTypeRef);
        fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
    }

    struct Owned(CFTypeRef);

    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) }
            }
        }
    }

    impl Owned {
        fn create(ptr: CFTypeRef) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }
    }

    #[derive(Clone, Copy)]
    #[repr(C)]
    struct Point {
        x: f64,
        y: f64,
    }

    #[derive(Clone, Copy)]
    #[repr(C)]
    struct Size {
        width: f64,
        height: f64,
    }

    pub fn perform(step: &ControlStep) -> Result<String> {
        ensure_trusted()?;
        match step.op.as_str() {
            "click" => click(step.target.trim()),
            "type" => type_text(step.text.trim()),
            "key" => press_key(step.key.trim()),
            "scroll" => scroll(step.direction.trim()),
            _ => Err(Error::Other("That computer action is not supported.".into())),
        }
    }

    fn ensure_trusted() -> Result<()> {
        let key = CFString::new("AXTrustedCheckOptionPrompt");
        let value = CFBoolean::true_value();
        let options = CFDictionary::from_CFType_pairs(&[(key, value)]);
        let trusted = unsafe { AXIsProcessTrustedWithOptions(options.as_CFTypeRef()) } != 0;
        if trusted {
            return Ok(());
        }
        Err(Error::Other(
            "Turn on TwanAgent in System Settings, Privacy & Security, Accessibility.".into(),
        ))
    }

    fn click(target: &str) -> Result<String> {
        if target.is_empty() {
            return Err(Error::Other("Say which control to click.".into()));
        }
        let app = focused_app()?;
        let mut seen = 0usize;
        let mut best_score = 0i32;
        let mut best_name = String::new();
        let mut best: Option<Owned> = None;
        visit(app.0, 0, &mut seen, target, &mut best_score, &mut best_name, &mut best);
        let Some(element) = best else {
            return Err(Error::Other(format!("I can't find \"{target}\".")));
        };
        let action = CFString::new("AXPress");
        let pressed = unsafe { AXUIElementPerformAction(element.0, action.as_concrete_TypeRef()) };
        if pressed != SUCCESS && !click_center(element.0) {
            return Err(Error::Other(format!("I found \"{best_name}\" but could not click it.")));
        }
        Ok(format!("Clicked {best_name}."))
    }

    fn visit(
        element: CFTypeRef,
        depth: usize,
        seen: &mut usize,
        target: &str,
        best_score: &mut i32,
        best_name: &mut String,
        best: &mut Option<Owned>,
    ) {
        if element.is_null() || depth > MAX_DEPTH || *seen >= MAX_NODES {
            return;
        }
        *seen += 1;
        let name = copy_string(element, "AXTitle")
            .or_else(|| copy_string(element, "AXDescription"))
            .unwrap_or_default();
        let role = copy_string(element, "AXRole").unwrap_or_default();
        let score = super::click_score(&name, &role, target);
        if score > *best_score {
            if let Some(kept) = retain(element) {
                *best_score = score;
                *best_name = name;
                *best = Some(kept);
            }
        }
        for child in copy_children(element) {
            visit(child.0, depth + 1, seen, target, best_score, best_name, best);
        }
    }

    fn type_text(text: &str) -> Result<String> {
        if text.is_empty() {
            return Err(Error::Other("Say what to type.".into()));
        }
        if text.chars().count() > 2_000 {
            return Err(Error::Other("That text is too long to type.".into()));
        }
        post_unicode(text)?;
        Ok(format!("Typed {text}."))
    }

    fn press_key(key: &str) -> Result<String> {
        let code = match key {
            "return" | "enter" => 0x24,
            "escape" | "esc" => 0x35,
            "tab" => 0x30,
            "space" => 0x31,
            "left" => 0x7B,
            "right" => 0x7C,
            "down" => 0x7D,
            "up" => 0x7E,
            _ => return Err(Error::Other(format!("I can't press {key}."))),
        };
        post_key(code)?;
        Ok(format!("Pressed {key}."))
    }

    fn scroll(direction: &str) -> Result<String> {
        let lines: i32 = match direction {
            "up" => 4,
            "down" => -4,
            _ => return Err(Error::Other("Say scroll up or scroll down.".into())),
        };
        let source = event_source()?;
        let event = CGEvent::new_scroll_event(
            source,
            core_graphics::event::ScrollEventUnit::LINE,
            1,
            lines,
            0,
            0,
        )
        .map_err(|_| Error::Other("Could not scroll.".into()))?;
        event.post(CGEventTapLocation::HID);
        Ok(format!("Scrolled {direction}."))
    }

    fn focused_app() -> Result<Owned> {
        let system = Owned::create(unsafe { AXUIElementCreateSystemWide() })
            .ok_or_else(|| Error::Other("Could not read the screen.".into()))?;
        let attr = CFString::new("AXFocusedApplication");
        let mut value: CFTypeRef = ptr::null();
        let err = unsafe {
            AXUIElementCopyAttributeValue(system.0, attr.as_concrete_TypeRef(), &mut value)
        };
        if err != SUCCESS {
            return Err(Error::Other("Could not see the front app.".into()));
        }
        let app = Owned::create(value).ok_or_else(|| Error::Other("Could not see the front app.".into()))?;
        let mut pid = 0i32;
        let _ = unsafe { AXUIElementGetPid(app.0, &mut pid) };
        if pid == std::process::id() as i32 {
            return Err(Error::Other("Click the app you want, then say it again.".into()));
        }
        Ok(app)
    }

    fn copy_string(element: CFTypeRef, attribute: &str) -> Option<String> {
        let attr = CFString::new(attribute);
        let mut value: CFTypeRef = ptr::null();
        let err = unsafe {
            AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value)
        };
        if err != SUCCESS {
            return None;
        }
        let owned = Owned::create(value)?;
        let text = unsafe { CFString::wrap_under_get_rule(owned.0 as CFStringRef) };
        let out = text.to_string();
        std::mem::forget(text);
        Some(out)
    }

    fn copy_children(element: CFTypeRef) -> Vec<Owned> {
        let attr = CFString::new("AXChildren");
        let mut value: CFTypeRef = ptr::null();
        let err = unsafe {
            AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value)
        };
        if err != SUCCESS {
            return Vec::new();
        }
        let Some(owned) = Owned::create(value) else {
            return Vec::new();
        };
        if unsafe { CFGetTypeID(owned.0) } != unsafe { CFArrayGetTypeID() } {
            return Vec::new();
        }
        let array = unsafe { CFArray::<CFTypeRef>::wrap_under_get_rule(owned.0 as CFArrayRef) };
        let mut children = Vec::new();
        for index in 0..array.len() {
            if let Some(child) = array.get(index) {
                if let Some(kept) = retain(*child) {
                    children.push(kept);
                }
            }
        }
        std::mem::forget(array);
        children
    }

    fn retain(ptr: CFTypeRef) -> Option<Owned> {
        if ptr.is_null() {
            None
        } else {
            Some(Owned(unsafe { CFRetain(ptr) }))
        }
    }

    fn click_center(element: CFTypeRef) -> bool {
        let Some(origin) = copy_value::<Point>(element, "AXPosition", POINT) else {
            return false;
        };
        let Some(size) = copy_value::<Size>(element, "AXSize", SIZE) else {
            return false;
        };
        if size.width < 1.0 || size.height < 1.0 {
            return false;
        }
        let point = CGPoint::new(origin.x + size.width / 2.0, origin.y + size.height / 2.0);
        post_click(point).is_ok()
    }

    fn copy_value<T: Copy>(element: CFTypeRef, attribute: &str, kind: i32) -> Option<T> {
        let attr = CFString::new(attribute);
        let mut value: CFTypeRef = ptr::null();
        let err = unsafe {
            AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value)
        };
        if err != SUCCESS {
            return None;
        }
        let owned = Owned::create(value)?;
        let mut out = std::mem::MaybeUninit::<T>::uninit();
        let ok = unsafe { AXValueGetValue(owned.0, kind, out.as_mut_ptr().cast()) } != 0;
        if !ok {
            return None;
        }
        Some(unsafe { out.assume_init() })
    }

    fn post_click(point: CGPoint) -> Result<()> {
        let source = event_source()?;
        let down = CGEvent::new_mouse_event(source.clone(), CGEventType::LeftMouseDown, point, CGMouseButton::Left)
            .map_err(|_| Error::Other("Could not click.".into()))?;
        let up = CGEvent::new_mouse_event(source, CGEventType::LeftMouseUp, point, CGMouseButton::Left)
            .map_err(|_| Error::Other("Could not click.".into()))?;
        down.post(CGEventTapLocation::HID);
        up.post(CGEventTapLocation::HID);
        Ok(())
    }

    fn post_key(code: u16) -> Result<()> {
        let source = event_source()?;
        let down = CGEvent::new_keyboard_event(source.clone(), code, true)
            .map_err(|_| Error::Other("Could not press that key.".into()))?;
        let up = CGEvent::new_keyboard_event(source, code, false)
            .map_err(|_| Error::Other("Could not press that key.".into()))?;
        down.post(CGEventTapLocation::HID);
        up.post(CGEventTapLocation::HID);
        Ok(())
    }

    fn post_unicode(text: &str) -> Result<()> {
        let source = event_source()?;
        let down = CGEvent::new_keyboard_event(source.clone(), 0, true)
            .map_err(|_| Error::Other("Could not type.".into()))?;
        down.set_string(text);
        let up = CGEvent::new_keyboard_event(source, 0, false)
            .map_err(|_| Error::Other("Could not type.".into()))?;
        up.set_string(text);
        down.post(CGEventTapLocation::HID);
        up.post(CGEventTapLocation::HID);
        Ok(())
    }

    fn event_source() -> Result<CGEventSource> {
        CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
            .map_err(|_| Error::Other("Could not control the keyboard.".into()))
    }
}
