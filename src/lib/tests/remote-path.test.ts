import assert from "node:assert/strict";
import { it } from "node:test";
import { remoteWorkspaceLine } from "../permission.ts";
import { isWindowsRemotePath, joinRemotePath, machineProject, sameRemotePath, typedWindowsProject, windowsRemotePath } from "../remote-path.ts";

it("normalizes Windows paths and refuses unsafe ones", () => {
  assert.equal(windowsRemotePath(" c:\\Users\\dev\\My App\\ "), "C:/Users/dev/My App");
  for (const bad of ["C:/", "C:/a/../b", "\\\\server\\share", "C:/con", "C:/a:b", "/srv/app"]) {
    assert.equal(windowsRemotePath(bad), null, bad);
  }
  assert.equal(isWindowsRemotePath("/srv"), false);
});

it("joins and compares per system", () => {
  assert.equal(joinRemotePath("/home/dev/", "projects", "app"), "/home/dev/projects/app");
  assert.equal(joinRemotePath("C:/Users/dev", "projects", "app"), "C:/Users/dev/projects/app");
  assert.throws(() => joinRemotePath("C:/Users/dev", "projects", "aux"));
  assert.ok(sameRemotePath("C:/App", "c:\\app"));
  assert.ok(!sameRemotePath("/App", "/app"));
});

it("accepts a typed Windows path", () => {
  assert.deepEqual(typedWindowsProject("d:\\work\\app"), { name: "app", path: "D:/work/app" });
  assert.deepEqual(machineProject("C:/Users/dev", "D:/work/app"), { name: "app", path: "D:/work/app" });
  assert.deepEqual(machineProject("/home/dev", "/app/"), { name: "app", path: "/home/dev/app" });
});

it("tells the model about cmd.exe only on Windows", () => {
  const remote = { machineName: "box", host: "example.com", user: "dev", port: 22, remotePath: "C:/app", online: true };
  assert.match(remoteWorkspaceLine(remote), /cmd\.exe/);
  assert.doesNotMatch(remoteWorkspaceLine({ ...remote, remotePath: "/srv/app" }), /cmd\.exe/);
});
