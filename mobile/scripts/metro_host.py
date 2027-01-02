#!/usr/bin/env python3
"""Adds the debug-only Metro host picker to the generated AppDelegate.swift."""
import os, re, sys

delegate, hosts = sys.argv[1], sys.argv[2]
if not re.fullmatch(r"[A-Za-z0-9.,:-]*", hosts):
    sys.exit("error: unexpected characters in the Metro host list")

BEGIN, END = "// metro-host:begin\n", "// metro-host:end\n"
with open(delegate) as f:
    text = f.read()
text = re.sub(r"\n?" + re.escape(BEGIN) + ".*?" + re.escape(END), "", text, flags=re.S)
text = re.sub(r"\n\s*if let missing = MetroHost\.choose.*", "", text)

call = re.search(r'([ \t]*)return RCTBundleURLProvider\.sharedSettings\(\)\.jsBundleURL\(forBundleRoot: "([^"]+)"\)', text)
if not call:
    sys.exit("error: couldn't find the debug bundle URL in AppDelegate.swift")
indent, root = call.groups()
text = text[:call.start()] + f'{indent}if let missing = MetroHost.choose(root: "{root}") {{ return missing }}\n' + text[call.start():]

with open(os.path.join(os.path.dirname(__file__), "metro-host.swift")) as f:
    picker = f.read().replace("@HOSTS@", hosts)
with open(delegate, "w") as f:
    f.write(text.rstrip("\n") + "\n\n" + BEGIN + picker + END)
