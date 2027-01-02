#!/usr/bin/env python3
"""Provisioning profile helpers for build-ios.sh. Reads local files only."""
import datetime, glob, hashlib, json, os, plistlib, re, subprocess, sys


def die(msg):
    sys.exit(f"error: {msg}")


def decode(path):
    out = subprocess.run(["security", "cms", "-D", "-i", path], capture_output=True)
    if out.returncode:
        return None
    return plistlib.loads(out.stdout)


def matches(pattern, value):
    return pattern == value or (pattern.endswith("*") and value.startswith(pattern[:-1]))


def find(spec):
    path = os.path.expanduser(spec)
    if os.path.isfile(path):
        prof = decode(path)
        if not prof:
            die(f"can't read provisioning profile {path}")
        return path, prof
    home = os.path.expanduser("~")
    found = []
    for d in ("Library/Developer/Xcode/UserData/Provisioning Profiles", "Library/MobileDevice/Provisioning Profiles"):
        for f in glob.glob(os.path.join(home, d, "*.mobileprovision")):
            prof = decode(f)
            if prof and spec in (prof.get("Name"), prof.get("UUID")):
                found.append((f, prof))
    if not found:
        die(f"no installed provisioning profile named '{spec}'")
    return max(found, key=lambda x: x[1]["ExpirationDate"])


def resolve_identity(spec, prof):
    allowed = {hashlib.sha1(c).hexdigest().upper() for c in prof.get("DeveloperCertificates", [])}
    out = subprocess.run(["security", "find-identity", "-v", "-p", "codesigning"], capture_output=True, text=True).stdout
    ids = re.findall(r'\d+\) ([0-9A-F]{40}) "(.*)"', out)
    hits = [h for h, name in ids if spec.upper() == h or spec in name]
    if not hits:
        die("signing identity not found in the keychain")
    for h in hits:
        if h in allowed:
            return h
    die("the provisioning profile doesn't include that signing identity")


def cmd_inspect(spec, team, identity, bundle, role="app"):
    """role is app, shared (the app's profile reused for the extension), or extension."""
    path, prof = find(spec)
    ent = prof.get("Entitlements", {})
    what = "extension provisioning profile" if role == "extension" else "provisioning profile"
    if team not in prof.get("TeamIdentifier", []):
        die(f"the {what} belongs to another team")
    if prof["ExpirationDate"] < datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None):
        die(f"the {what} has expired")
    prefix = prof["ApplicationIdentifierPrefix"][0]
    app_id = f"{prefix}.{bundle}"
    if not matches(ent.get("application-identifier", ""), app_id):
        if role == "shared":
            die(f"the provisioning profile covers the app but not its Live Activity extension {bundle}.\n"
                f"Use a wildcard profile that covers both, or set IOS_EXTENSION_PROVISIONING_PROFILE in signing.local.env\n"
                f"to an existing profile for {bundle}. This script never creates profiles.")
        die(f"the {what} doesn't cover bundle id {bundle}")
    print(json.dumps({
        "path": os.path.abspath(path),
        "uuid": prof["UUID"],
        "managed": bool(prof.get("IsXcodeManaged")),
        "identity": resolve_identity(identity, prof),
    }))


def cmd_entitlements(path, bundle, requested, dest, role="app"):
    """Concrete entitlements for this app or extension, limited to what the profile grants."""
    prof = decode(path)
    granted = prof["Entitlements"]
    app_id = f"{prof['ApplicationIdentifierPrefix'][0]}.{bundle}"
    if not matches(granted.get("application-identifier", ""), app_id):
        die(f"the provisioning profile doesn't cover bundle id {bundle}")
    ent = {"application-identifier": app_id, "com.apple.developer.team-identifier": prof["TeamIdentifier"][0]}
    if "get-task-allow" in granted:
        ent["get-task-allow"] = granted["get-task-allow"]
    # expo-secure-store keeps the device key in the keychain. The extension stores nothing.
    if role == "app" and any(matches(g, app_id) for g in granted.get("keychain-access-groups", [])):
        ent["keychain-access-groups"] = [app_id]
    if requested and os.path.isfile(requested):
        with open(requested, "rb") as f:
            for k, v in plistlib.load(f).items():
                if k not in granted:
                    die(f"the app asks for '{k}', which the profile doesn't grant")
                ent.setdefault(k, v)
    with open(dest, "wb") as f:
        plistlib.dump(ent, f)


def cmd_patch(pbxproj, team, identity, uuid, config="Release", ext_bundle="", ext_uuid="", ext_identity=""):
    """Manual signing on one config of the app and extension targets only. Pods are untouched."""
    with open(pbxproj) as f:
        text = f.read()
    keys = ("CODE_SIGN_STYLE", "CODE_SIGN_IDENTITY", "DEVELOPMENT_TEAM", "PROVISIONING_PROFILE_SPECIFIER")
    done = set()

    def fix(m):
        block = m.group(0)
        if "INFOPLIST_FILE" not in block or f"name = {config};" not in block:
            return block
        found = re.search(r'PRODUCT_BUNDLE_IDENTIFIER = "?([^";]*)"?;', block)
        ext = bool(ext_bundle) and bool(found) and found.group(1) == ext_bundle
        if not ext and "APPLICATION_EXTENSION_API_ONLY = YES" in block:
            die("the Xcode project has an extension this script doesn't know how to sign")
        done.add("extension" if ext else "app")
        values = ("Manual", (ext_identity or identity) if ext else identity, team, (ext_uuid or uuid) if ext else uuid)
        block = re.sub(r'\n\s*"?(%s)(\[[^\]]*\])?"? = [^;]*;' % "|".join(keys), "", block)
        add = "".join(f"\n\t\t\t\t{k} = \"{v}\";" for k, v in zip(keys, values))
        return block.replace("buildSettings = {", "buildSettings = {" + add, 1)

    new, _ = re.subn(r"isa = XCBuildConfiguration;.*?name = \w+;", fix, text, flags=re.S)
    if "app" not in done:
        die("couldn't find the app target in the Xcode project")
    if ext_bundle and "extension" not in done:
        die(f"couldn't find the extension target {ext_bundle} in the Xcode project")
    with open(pbxproj, "w") as f:
        f.write(new)


def cmd_verify(bundle_path, bundle):
    """Checks that a signed bundle carries a profile and entitlements for its own id."""
    prof = decode(os.path.join(bundle_path, "embedded.mobileprovision"))
    if not prof:
        die(f"{os.path.basename(bundle_path)} has no embedded provisioning profile")
    app_id = f"{prof['ApplicationIdentifierPrefix'][0]}.{bundle}"
    if not matches(prof["Entitlements"].get("application-identifier", ""), app_id):
        die(f"the profile embedded in {os.path.basename(bundle_path)} doesn't cover {bundle}")
    out = subprocess.run(["codesign", "-d", "--entitlements", ":-", bundle_path], capture_output=True).stdout
    try:
        signed = plistlib.loads(out).get("application-identifier")
    except Exception:
        signed = None
    if signed != app_id:
        die(f"{os.path.basename(bundle_path)} isn't signed for {bundle}")


{"inspect": cmd_inspect, "entitlements": cmd_entitlements, "patch": cmd_patch, "verify": cmd_verify}[sys.argv[1]](*sys.argv[2:])
