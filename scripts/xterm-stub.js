export class Terminal {
  constructor() {}
  open() {}
  loadAddon() {}
  dispose() {}
  onData() {
    return { dispose() {} };
  }
  onResize() {
    return { dispose() {} };
  }
}

export class FitAddon {
  fit() {}
  dispose() {}
}
