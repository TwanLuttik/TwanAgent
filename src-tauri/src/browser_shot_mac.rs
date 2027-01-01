//! The hidden WebKit view behind `browser_screenshot`, and the steps of one capture.

use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread::sleep;
use std::time::{Duration, Instant};

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSWindow, NSWindowAnimationBehavior, NSWindowCollectionBehavior,
    NSWindowStyleMask,
};
use objc2_foundation::{
    NSError, NSHTTPURLResponse, NSPoint, NSProcessInfo, NSRect, NSSize, NSString, NSURLRequest,
    NSURLRequestCachePolicy, NSURL, NSUUID,
};
use objc2_web_kit::{
    WKAudiovisualMediaTypes, WKFrameInfo, WKMediaCaptureType, WKNavigation, WKNavigationAction,
    WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationResponse,
    WKNavigationResponsePolicy, WKPermissionDecision, WKSecurityOrigin, WKUIDelegate, WKUserScript,
    WKUserScriptInjectionTime, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore,
};
use tauri::Url;

use super::{encode_snapshot, is_local, load_failure, start_snapshot, Outcome, PageState};
use crate::browser::{allowed_navigation, allowed_page};
use crate::error::{Error, Result};

const WATCHER: &str = include_str!("browser_shot.js");
const ASK: &str = "window.__twanagentShot ? window.__twanagentShot() : ''";

const LOAD_WAIT: Duration = Duration::from_secs(20);
/// How long a page that already shows its document may keep loading the rest.
const REST_WAIT: Duration = Duration::from_secs(8);
/// Extra time after `settle_ms` for requests, images, fonts, and animations.
const BUSY_WAIT: Duration = Duration::from_secs(3);
/// Extra time for a page that is still one flat color.
const BLANK_WAIT: Duration = Duration::from_secs(3);
/// The same, once the page has thrown or was already tried.
const BROKEN_WAIT: Duration = Duration::from_millis(1_200);
/// A dev server started in the background may need a moment.
const STARTUP_WAIT: Duration = Duration::from_millis(2_000);
const POLL: Duration = Duration::from_millis(50);
/// Kept off the desktop, so the window cannot catch clicks or file drops.
const OFFSCREEN: (f64, f64) = (-10_000.0, -10_000.0);
/// `_WKMediaAudioMuted` in WebKit's private `_WKMediaMutedState`.
const AUDIO_MUTED: usize = 1;
const CANCELLED: isize = -999;

#[derive(Clone, Debug)]
enum Failure {
    Load(isize, String),
    Refused(String),
    Crashed,
}

#[derive(Clone, Debug, Default)]
struct Nav {
    /// False between captures, when the view rests on an empty page.
    active: bool,
    /// The navigation WebKit is working on, by address.
    current: usize,
    loading: bool,
    commits: u32,
    status: u16,
    failure: Option<Failure>,
    /// When the first load was cancelled with nothing after it.
    cancelled: Option<Instant>,
    /// The empty page between captures is still on its way.
    resting: bool,
}

type Shared = Arc<Mutex<Nav>>;

fn lock(nav: &Shared) -> MutexGuard<'_, Nav> {
    nav.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn address(navigation: Option<&WKNavigation>) -> usize {
    navigation.map_or(0, |nav| nav as *const WKNavigation as usize)
}

fn link(url: Option<Retained<NSURL>>) -> String {
    url.and_then(|url| url.absoluteString())
        .map(|url| url.to_string())
        .unwrap_or_default()
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "TwanAgentShotDelegate"]
    #[ivars = Shared]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl WKNavigationDelegate for Delegate {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide(
            &self,
            _view: &WKWebView,
            action: &WKNavigationAction,
            handler: &block2::DynBlock<dyn Fn(WKNavigationActionPolicy)>,
        ) {
            let allow = unsafe { self.allow(action) };
            handler.call((if allow {
                WKNavigationActionPolicy::Allow
            } else {
                WKNavigationActionPolicy::Cancel
            },));
        }

        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn respond(
            &self,
            _view: &WKWebView,
            response: &WKNavigationResponse,
            handler: &block2::DynBlock<dyn Fn(WKNavigationResponsePolicy)>,
        ) {
            let mut allow = true;
            unsafe {
                if response.isForMainFrame() {
                    let answer = response.response();
                    let mut nav = lock(self.ivars());
                    if nav.active {
                        if !response.canShowMIMEType() {
                            allow = false;
                            let kind = answer
                                .MIMEType()
                                .map(|kind| kind.to_string())
                                .unwrap_or_default();
                            nav.refuse(format!("that link is a download ({kind}), not a page."));
                        } else if let Ok(http) = answer.downcast::<NSHTTPURLResponse>() {
                            nav.status = http.statusCode().clamp(0, 999) as u16;
                        }
                    }
                }
            }
            handler.call((if allow {
                WKNavigationResponsePolicy::Allow
            } else {
                WKNavigationResponsePolicy::Cancel
            },));
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn started(&self, _view: &WKWebView, navigation: Option<&WKNavigation>) {
            let mut nav = lock(self.ivars());
            if nav.active {
                nav.current = address(navigation);
                nav.loading = true;
                nav.cancelled = None;
            }
        }

        #[unsafe(method(webView:didCommitNavigation:))]
        fn committed(&self, _view: &WKWebView, navigation: Option<&WKNavigation>) {
            let mut nav = lock(self.ivars());
            if nav.active && nav.current == address(navigation) {
                nav.commits += 1;
            }
        }

        #[unsafe(method(webView:didFinishNavigation:))]
        fn finished(&self, _view: &WKWebView, navigation: Option<&WKNavigation>) {
            let mut nav = lock(self.ivars());
            if nav.current != address(navigation) {
                return;
            }
            if nav.active {
                nav.loading = false;
            } else {
                nav.resting = false;
            }
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed_early(
            &self,
            _view: &WKWebView,
            navigation: Option<&WKNavigation>,
            error: &NSError,
        ) {
            self.failed(navigation, error);
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn failed_late(
            &self,
            _view: &WKWebView,
            navigation: Option<&WKNavigation>,
            error: &NSError,
        ) {
            self.failed(navigation, error);
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn terminated(&self, _view: &WKWebView) {
            let mut nav = lock(self.ivars());
            nav.failure = Some(Failure::Crashed);
            nav.loading = false;
        }
    }

    unsafe impl WKUIDelegate for Delegate {
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media(
            &self,
            _view: &WKWebView,
            _origin: &WKSecurityOrigin,
            _frame: &WKFrameInfo,
            _kind: WKMediaCaptureType,
            handler: &block2::DynBlock<dyn Fn(WKPermissionDecision)>,
        ) {
            handler.call((WKPermissionDecision::Deny,));
        }
    }
);

impl Nav {
    /// Once a page is showing, a refused move away from it just leaves it there.
    fn refuse(&mut self, why: String) {
        if self.commits == 0 && self.failure.is_none() {
            self.failure = Some(Failure::Refused(why));
        }
    }
}

impl Delegate {
    unsafe fn allow(&self, action: &WKNavigationAction) -> bool {
        let raw = link(action.request().URL());
        let Some(frame) = action.targetFrame() else {
            return false;
        };
        let mut nav = lock(self.ivars());
        let parsed = raw.parse::<Url>().ok();
        if !frame.isMainFrame() {
            // Frames inside a page may be built from inline content.
            return nav.active
                && parsed.is_some_and(|url| url.scheme() == "data" || allowed_navigation(&url));
        }
        if !nav.active {
            return raw == "about:blank";
        }
        if parsed.as_ref().is_some_and(allowed_page) {
            return true;
        }
        nav.refuse(format!(
            "the page tried to open {}, which is not allowed.",
            super::clip(&raw, 200)
        ));
        false
    }

    fn failed(&self, navigation: Option<&WKNavigation>, error: &NSError) {
        let mut nav = lock(self.ivars());
        if nav.current != address(navigation) {
            return;
        }
        if !nav.active {
            nav.resting = false;
            return;
        }
        nav.loading = false;
        if nav.commits > 0 || nav.failure.is_some() {
            return;
        }
        let code = error.code();
        if code == CANCELLED {
            nav.cancelled = Some(Instant::now());
        } else {
            nav.failure = Some(Failure::Load(
                code,
                error.localizedDescription().to_string(),
            ));
        }
    }
}

struct Stage {
    window: Retained<NSWindow>,
    view: Retained<WKWebView>,
    _delegate: Retained<Delegate>,
    nav: Shared,
}

thread_local! {
    static STAGE: RefCell<Option<Stage>> = const { RefCell::new(None) };
}

fn frame(width: f64, height: f64) -> NSRect {
    NSRect::new(
        NSPoint::new(OFFSCREEN.0, OFFSCREEN.1),
        NSSize::new(width, height),
    )
}

impl Stage {
    unsafe fn new(mtm: MainThreadMarker, width: f64, height: f64) -> Self {
        let config = WKWebViewConfiguration::new(mtm);
        let major = NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion;
        // Shares sign-ins with the in-app browser. Older systems have only the app's own store.
        let store = if major >= 14 {
            WKWebsiteDataStore::dataStoreForIdentifier(
                &NSUUID::from_bytes(crate::browser::DATA_STORE),
                mtm,
            )
        } else {
            WKWebsiteDataStore::nonPersistentDataStore(mtm)
        };
        config.setWebsiteDataStore(&store);
        config.setMediaTypesRequiringUserActionForPlayback(WKAudiovisualMediaTypes::None);
        let script = WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
            WKUserScript::alloc(mtm),
            &NSString::from_str(WATCHER),
            WKUserScriptInjectionTime::AtDocumentStart,
            true,
        );
        config.userContentController().addUserScript(&script);

        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            frame(width, height),
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setReleasedWhenClosed(false);
        // Transparent and click-through in case macOS pulls it on screen.
        window.setAlphaValue(0.0);
        window.setIgnoresMouseEvents(true);
        window.setHasShadow(false);
        window.setCanHide(false);
        window.setAnimationBehavior(NSWindowAnimationBehavior::None);
        window.setExcludedFromWindowsMenu(true);
        window.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Transient
                | NSWindowCollectionBehavior::IgnoresCycle
                | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );

        let inner = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(width, height));
        let view = WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), inner, &config);
        let nav = Shared::default();
        let delegate = Delegate::alloc(mtm).set_ivars(nav.clone());
        let delegate: Retained<Delegate> = msg_send![super(delegate), init];
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        view.setCustomUserAgent(Some(&NSString::from_str(&crate::browser::user_agent())));
        // Private WebKit calls. Without them the page still loads and is
        // captured, only with animations paused.
        if view.respondsToSelector(sel!(_setWindowOcclusionDetectionEnabled:)) {
            let _: () = msg_send![&*view, _setWindowOcclusionDetectionEnabled: false];
        }
        // A page that counts as visible may autoplay sound.
        if view.respondsToSelector(sel!(_setPageMuted:)) {
            let _: () = msg_send![&*view, _setPageMuted: AUDIO_MUTED];
        }
        window.setContentView(Some(&view));
        Stage {
            window,
            view,
            _delegate: delegate,
            nav,
        }
    }

    /// WebKit pauses `requestAnimationFrame` and transitions in a window that
    /// is ordered out, so the window is ordered in while a capture runs.
    fn wake(&self, width: f64, height: f64) {
        self.window.setFrame_display(frame(width, height), false);
        self.window.orderBack(None);
    }

    unsafe fn load(&self, url: &str, policy: NSURLRequestCachePolicy) -> bool {
        let Some(target) = NSURL::URLWithString(&NSString::from_str(url)) else {
            return false;
        };
        let request =
            NSURLRequest::requestWithURL_cachePolicy_timeoutInterval(&target, policy, 30.0);
        *lock(&self.nav) = Nav {
            active: true,
            loading: true,
            ..Nav::default()
        };
        match self.view.loadRequest(&request) {
            Some(navigation) => {
                lock(&self.nav).current = address(Some(&navigation));
                true
            }
            None => false,
        }
    }

    /// Leave the page, so it stops running and the next capture starts clean.
    unsafe fn rest(&self) {
        *lock(&self.nav) = Nav::default();
        self.view.stopLoading();
        if let Some(navigation) = self
            .view
            .loadHTMLString_baseURL(&NSString::from_str(""), None)
        {
            let mut nav = lock(&self.nav);
            nav.current = address(Some(&navigation));
            nav.resting = true;
        }
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        unsafe {
            self.view.stopLoading();
            self.view.setNavigationDelegate(None);
            self.view.setUIDelegate(None);
        }
        self.window.orderOut(None);
        self.window.close();
    }
}

extern "C" {
    static _dispatch_main_q: c_void;
    fn dispatch_async_f(
        queue: *const c_void,
        context: *mut c_void,
        work: extern "C" fn(*mut c_void),
    );
}

type Job = Box<dyn FnOnce(MainThreadMarker) + Send>;

extern "C" fn run_job(context: *mut c_void) {
    let job = unsafe { Box::from_raw(context.cast::<Job>()) };
    if let Some(mtm) = MainThreadMarker::new() {
        job(mtm);
    }
}

fn post(job: Job) {
    let context = Box::into_raw(Box::new(job)).cast::<c_void>();
    unsafe { dispatch_async_f(std::ptr::addr_of!(_dispatch_main_q), context, run_job) };
}

fn no_answer() -> Error {
    Error::Other("the browser did not respond".into())
}

fn on_main<T: Send + 'static>(
    work: impl FnOnce(MainThreadMarker) -> T + Send + 'static,
) -> Result<T> {
    let (tx, rx) = mpsc::channel();
    post(Box::new(move |mtm| {
        let _ = tx.send(work(mtm));
    }));
    rx.recv_timeout(Duration::from_secs(15))
        .map_err(|_| no_answer())
}

fn with_stage<T: Send + 'static>(work: impl FnOnce(&Stage) -> T + Send + 'static) -> Result<T> {
    on_main(move |_| STAGE.with(|stage| stage.borrow().as_ref().map(work)))?.ok_or_else(no_answer)
}

fn rest() {
    let Ok(nav) = with_stage(|stage| unsafe {
        stage.rest();
        stage.nav.clone()
    }) else {
        return;
    };
    settle_rest(&nav);
}

/// A load started while the empty page is on its way would be mixed up with it.
fn settle_rest(nav: &Shared) {
    let begun = Instant::now();
    while lock(nav).resting {
        if begun.elapsed() > Duration::from_secs(2) {
            discard();
            return;
        }
        sleep(Duration::from_millis(10));
    }
}

fn discard() {
    let _ = on_main(|_| drop(STAGE.with(|stage| stage.borrow_mut().take())));
}

enum Stop {
    Failed(Failure),
    Other(Error),
}

impl From<Error> for Stop {
    fn from(err: Error) -> Self {
        Stop::Other(err)
    }
}

pub(super) fn shoot(url: &Url, width: f64, height: f64, pause: u64) -> Result<(Vec<u8>, Outcome)> {
    let result = attempts(url, width, height, pause);
    let rested = with_stage(|stage| unsafe {
        stage.rest();
        stage.window.orderOut(None);
    });
    if rested.is_err() {
        discard();
    }
    result.map_err(|stop| match stop {
        Stop::Other(err) => err,
        Stop::Failed(Failure::Load(code, text)) => Error::Other(load_failure(url, code, &text)),
        Stop::Failed(Failure::Refused(why)) => Error::Other(why),
        Stop::Failed(Failure::Crashed) => Error::Other("the page crashed while loading.".into()),
    })
}

fn attempts(
    url: &Url,
    width: f64,
    height: f64,
    pause: u64,
) -> std::result::Result<(Vec<u8>, Outcome), Stop> {
    let local = is_local(url);
    let begun = Instant::now();
    let mut crashed = false;
    let first = loop {
        match attempt(url, width, height, pause, BLANK_WAIT) {
            Err(Stop::Failed(Failure::Load(-1004, _)))
                if local && begun.elapsed() < STARTUP_WAIT =>
            {
                sleep(Duration::from_millis(400));
            }
            Err(Stop::Failed(Failure::Crashed)) if !crashed => {
                crashed = true;
                discard();
            }
            other => break other?,
        }
    };
    let outcome = &first.1;
    // A cold dev server often breaks the first load while it prepares its modules.
    if outcome.blank && local && pause > 0 && outcome.status < 400 && !outcome.unfinished {
        rest();
        if let Ok(second) = attempt(url, width, height, pause, BROKEN_WAIT) {
            return Ok(second);
        }
    }
    Ok(first)
}

fn attempt(
    url: &Url,
    width: f64,
    height: f64,
    pause: u64,
    patience: Duration,
) -> std::result::Result<(Vec<u8>, Outcome), Stop> {
    let target = url.to_string();
    // Agents capture the same address again to see a change.
    let policy = if is_local(url) {
        NSURLRequestCachePolicy::ReloadIgnoringLocalCacheData
    } else {
        NSURLRequestCachePolicy::ReloadRevalidatingCacheData
    };
    if let Ok(nav) = with_stage(|stage| stage.nav.clone()) {
        settle_rest(&nav);
    }
    let woke = on_main(move |mtm| {
        STAGE.with(|slot| {
            let mut slot = slot.borrow_mut();
            let stage = slot.get_or_insert_with(|| unsafe { Stage::new(mtm, width, height) });
            let asleep = !stage.window.isVisible();
            stage.wake(width, height);
            asleep
        })
    })?;
    if woke {
        // WebKit hears that the window is back a moment later. A page that
        // starts before then believes it is hidden.
        sleep(Duration::from_millis(60));
    }
    let nav =
        with_stage(move |stage| unsafe { stage.load(&target, policy) }.then(|| stage.nav.clone()))?
            .ok_or_else(|| Error::Other("that link cannot be opened".into()))?;

    let mut unfinished = wait_for_load(&nav)?;
    let mut seen = lock(&nav).commits;
    let mut page = ask();
    if page.hidden {
        with_stage(move |stage| {
            stage.window.orderOut(None);
            stage.wake(width, height);
        })?;
    }
    let html = page.is_html();
    let deadline = Instant::now() + LOAD_WAIT;
    let mut moves = 0;
    loop {
        sleep(Duration::from_millis(pause));
        page = ask();
        if pause > 0 && html && !unfinished {
            let until = Instant::now() + BUSY_WAIT;
            while !page.busy.is_empty() && !lock(&nav).loading && Instant::now() < until {
                sleep(Duration::from_millis(100));
                page = ask();
            }
        }
        let now = lock(&nav).clone();
        check(&now)?;
        // The page moved on by itself, as sign-in and app redirects do.
        // A page that never stops reloading is captured as it is.
        moves += 1;
        if (now.loading && !unfinished || now.commits != seen)
            && moves <= 4
            && Instant::now() < deadline
        {
            unfinished = wait_for_load(&nav)?;
            seen = lock(&nav).commits;
            continue;
        }
        break;
    }

    let (mut png, mut blank) = snapshot()?;
    if blank && html && pause > 0 && !unfinished && lock(&nav).status < 400 {
        let until = Instant::now()
            + if page.errors.is_empty() {
                patience
            } else {
                BROKEN_WAIT
            };
        while blank && Instant::now() < until {
            sleep(Duration::from_millis(500));
            if lock(&nav).loading && !unfinished {
                unfinished = wait_for_load(&nav)?;
                sleep(Duration::from_millis(pause));
            }
            check(&lock(&nav))?;
            (png, blank) = snapshot()?;
        }
        page = ask();
    }
    let now = lock(&nav).clone();
    check(&now)?;
    if blank && unfinished {
        return Err(
            Error::Other("the page did not finish loading and showed nothing yet.".into()).into(),
        );
    }
    Ok((
        png,
        Outcome {
            status: now.status,
            blank: blank && html,
            unfinished,
            page,
        },
    ))
}

fn check(nav: &Nav) -> std::result::Result<(), Stop> {
    match &nav.failure {
        Some(failure) => Err(Stop::Failed(failure.clone())),
        None => Ok(()),
    }
}

/// True when the document arrived but was still loading at the deadline.
fn wait_for_load(nav: &Shared) -> std::result::Result<bool, Stop> {
    let begun = Instant::now();
    let mut shown: Option<Instant> = None;
    let mut arrived: Option<Instant> = None;
    let mut asked = Instant::now();
    loop {
        let now = lock(nav).clone();
        check(&now)?;
        if now.commits > 0 && !now.loading {
            return Ok(false);
        }
        if now
            .cancelled
            .is_some_and(|at| at.elapsed() > Duration::from_secs(1))
        {
            return Err(Stop::Failed(Failure::Refused(
                "the server sent nothing to show (an empty response or a download).".into(),
            )));
        }
        if now.commits > 0 {
            let since = *arrived.get_or_insert_with(Instant::now);
            if shown.is_none() && asked.elapsed() > Duration::from_secs(1) {
                asked = Instant::now();
                let page = ask();
                if page.ready == "interactive" || page.ready == "complete" {
                    shown = Some(Instant::now());
                }
            }
            let late = shown.is_some_and(|at| at.elapsed() > REST_WAIT)
                || since.elapsed() > REST_WAIT * 2
                || begun.elapsed() > LOAD_WAIT;
            if late {
                // WebKit may hold back painting until the load ends.
                with_stage(|stage| unsafe { stage.view.stopLoading() })?;
                return Ok(true);
            }
        } else if begun.elapsed() > LOAD_WAIT {
            return Err(Error::Other(format!(
                "the server did not answer within {} seconds.",
                LOAD_WAIT.as_secs()
            ))
            .into());
        }
        sleep(POLL);
    }
}

/// What the watcher saw. Empty when the page cannot say.
fn ask() -> PageState {
    let (tx, rx) = mpsc::channel::<String>();
    let sent = with_stage(move |stage| unsafe {
        let done = block2::RcBlock::new(move |value: *mut AnyObject, _error: *mut NSError| {
            let text = value
                .as_ref()
                .and_then(|value| value.downcast_ref::<NSString>())
                .map(|text| text.to_string())
                .unwrap_or_default();
            let _ = tx.send(text);
        });
        stage
            .view
            .evaluateJavaScript_completionHandler(&NSString::from_str(ASK), Some(&done));
    });
    if sent.is_err() {
        return PageState::default();
    }
    rx.recv_timeout(Duration::from_secs(3))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn snapshot() -> Result<(Vec<u8>, bool)> {
    let take = |fresh: bool, wait: u64| -> Option<Result<(Vec<u8>, bool)>> {
        let (tx, rx) = mpsc::channel();
        let sent = with_stage(move |stage| unsafe {
            start_snapshot(&stage.view, fresh, move |image, error| {
                let _ = tx.send(encode_snapshot(image, error, false, true));
            });
        });
        if let Err(err) = sent {
            return Some(Err(err));
        }
        rx.recv_timeout(Duration::from_secs(wait)).ok()
    };
    match take(true, 8) {
        Some(Ok(shot)) => Ok(shot),
        // Waiting for a new frame can stall. What was last drawn is better than nothing.
        _ => take(false, 5).unwrap_or_else(|| Err(Error::Other("the screenshot timed out".into()))),
    }
}
