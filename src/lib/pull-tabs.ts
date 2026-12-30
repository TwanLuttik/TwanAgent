/** A pull request sitting in the tab bar. Closing it is separate from leaving it to read a chat. */
export type PullTab = {
  id: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
};

export type PullTabsState = {
  tabs: PullTab[];
  activeId: string | null;
  /** The center stage is showing this pull request. Chat and files stay in the tab bar. */
  focused: boolean;
};

export function pullTabId(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`;
}

export function emptyPullTabs(): PullTabsState {
  return { tabs: [], activeId: null, focused: false };
}

export function openPullTab(state: PullTabsState, owner: string, repo: string, number: number): PullTabsState {
  const ownerName = owner.trim();
  const repoName = repo.trim();
  if (!ownerName || !repoName || !Number.isInteger(number) || number < 1) return state;
  const wanted = pullTabId(ownerName, repoName, number);
  // GitHub ignores case in owner and repository names.
  const id = state.tabs.find((tab) => tab.id.toLowerCase() === wanted.toLowerCase())?.id ?? wanted;
  if (state.tabs.some((tab) => tab.id === id)) {
    if (state.activeId === id && state.focused) return state;
    return { ...state, activeId: id, focused: true };
  }
  const tab: PullTab = { id, owner: ownerName, repo: repoName, number, title: "" };
  return { tabs: [...state.tabs, tab], activeId: id, focused: true };
}

export function closePullTab(state: PullTabsState, id: string): PullTabsState {
  const idx = state.tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (tabs.length === 0) return emptyPullTabs();
  if (state.activeId !== id) return { ...state, tabs };
  const neighbor = tabs[idx] ?? tabs[idx - 1];
  return { tabs, activeId: neighbor?.id ?? null, focused: state.focused };
}

export function selectPullTab(state: PullTabsState, id: string): PullTabsState {
  if (!state.tabs.some((tab) => tab.id === id)) return state;
  if (state.activeId === id && state.focused) return state;
  return { ...state, activeId: id, focused: true };
}

export function blurPullTabs(state: PullTabsState): PullTabsState {
  if (!state.focused) return state;
  return { ...state, focused: false };
}

export function titlePullTab(state: PullTabsState, id: string, title: string): PullTabsState {
  const next = title.trim();
  const idx = state.tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return state;
  const current = state.tabs[idx];
  if (!current || current.title === next) return state;
  const tabs = state.tabs.slice();
  tabs[idx] = { ...current, title: next };
  return { ...state, tabs };
}

export function pullTabLabel(tab: PullTab): string {
  const title = tab.title.trim();
  if (title) return title;
  return `#${tab.number}`;
}

export function activePullTab(state: PullTabsState): PullTab | null {
  if (!state.activeId) return null;
  return state.tabs.find((tab) => tab.id === state.activeId) ?? null;
}
