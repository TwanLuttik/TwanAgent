fn main() {
    println!("cargo:rerun-if-env-changed=TWANAGENT_SERVER_VERSION");
    let baked = std::env::var("TWANAGENT_SERVER_VERSION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".into()));
    if !version_token(&baked) {
        panic!("TWANAGENT_SERVER_VERSION must look like 1.0.0-beta.12, not {baked}");
    }
    println!("cargo:rustc-env=TWANAGENT_SERVER_VERSION_BAKED={baked}");
}

/// The desktop finds the version by reading `twanagent-server <this>` out of the binary.
/// Anything else is dropped, and the build looks like it has no version.
fn version_token(value: &str) -> bool {
    let mut chars = value.chars();
    if !chars.next().is_some_and(|ch| ch.is_ascii_digit()) {
        return false;
    }
    value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '-')
}
