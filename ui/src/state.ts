import { loadSavedLang, type UiLang } from './i18n.ts';
import type { HostCapabilities } from './transport.ts';

export type CoderMode = 'run' | 'plan-dir' | 'test' | 'fix';

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  repoDir: string;
  activeBranch: string;
  planDir: string;
  mode: CoderMode;
  activeJob: { jobId: string; status: string; mode: string } | null;
  lastStatus: string;
  messageCount: number;
}

export interface SessionDoc {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  repoDir: string;
  baseBranch: string;
  activeBranch: string;
  planDir: string;
  settings: {
    mode: CoderMode;
    verifyCmd: string;
    web: boolean;
    webProvider: string;
    dryRun: boolean;
    autoApprove: boolean;
    continueOnError: boolean;
    numCtx: number;
    maxSteps: number;
    maxMinutes: number;
    planMaxMinutes?: number;
    codeModel?: string;
    verifyModel?: string;
  };
  activeJob: { jobId: string; status: string; mode: string } | null;
  lastStatus: string;
  messages: Array<{
    id: string;
    role: string;
    kind: string;
    text?: string;
    payload?: any;
    ts: string;
  }>;
}

export interface PlanFolderInfo {
  planName: string;
  planDir: string;
  phaseCount: number;
  completedCount?: number;
  phases: Array<{
    index: number;
    id: string;
    fileName: string;
    title: string;
    task: string;
    files: string[];
    verify: string;
    web: boolean;
    maxSteps: number | null;
    completed?: boolean;
    completedBy?: 'session' | 'git' | null;
  }>;
}

export interface FolderEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  hasPlansDir: boolean;
  plansDirPath: string;
  isPlanFolder: boolean;
}

export interface FolderQuickRoot {
  label: string;
  path: string;
  kind: 'recent' | 'home' | 'folder';
}

export interface FolderModalState {
  open: boolean;
  purpose: 'repo' | 'plan';
  currentDir: string;
  pathDraft: string;
  parentDir: string;
  homeDir: string;
  isGitRepo: boolean;
  detectedRepoRoot: string;
  hasPlansDir: boolean;
  plansDirPath: string;
  planCount: number;
  planNames: string[];
  quickRoots: FolderQuickRoot[];
  entries: FolderEntry[];
  loading: boolean;
  error: string;
}

export interface AppState {
  loading: boolean;
  dataDir: string;
  defaultRepoDir: string;
  recentRepos: string[];
  repoState: any;
  ollama: any;
  modelCatalog: any;
  sessions: SessionSummary[];
  showArchived: boolean;
  searchQuery: string;
  activeSession: SessionDoc | null;
  plansBaseDir: string;
  customPlansBaseDir: string;
  planPathDraft: string;
  plans: PlanFolderInfo[];
  selectedPlanDir: string;
  selectedPhaseIds: string[];
  startFromPhase: string;
  phaseListMode: 'collapsed' | 'normal' | 'expanded';
  sidebarOpen: boolean;
  optionsOpen: boolean;
  folderModal: FolderModalState | null;
  activeJobId: string | null;
  activeJobStatus: string | null;
  activeJobCursor: number;
  activeStartedAt: string;
  activeProgress: any | null;
  activityLogOpen: boolean;
  liveEvents: any[];
  pendingPlan: any;
  lang: UiLang;
  composerTask: string;
  composerFiles: string;
  composerSpec: string;
  composerTarget: string;
  composerOutput: string;
  composerOverwrite: boolean;
  composerLogFile: string;
  showNewPlanForm: boolean;
  newPlanName: string;
  newPlanPhases: number;
  diffModal: { open: boolean; title: string; diffStat: string; diff: string } | null;
  guideModal: { open: boolean; tab: 'start' | 'modes' | 'cloud' | 'models' };
  modelsModalOpen: boolean;
  showTips: boolean;
  toast: { text: string; isError: boolean } | null;
  capabilities: HostCapabilities;
}

export function createInitialState(capabilities: HostCapabilities): AppState {
  return {
    loading: true,
    dataDir: '',
    defaultRepoDir: '',
    recentRepos: [],
    repoState: null,
    ollama: null,
    modelCatalog: null,
    sessions: [],
    showArchived: false,
    searchQuery: '',
    activeSession: null,
    plansBaseDir: '',
    customPlansBaseDir: '',
    planPathDraft: '',
    plans: [],
    selectedPlanDir: '',
    selectedPhaseIds: [],
    startFromPhase: '1',
    phaseListMode: 'normal',
    sidebarOpen: typeof window !== 'undefined' ? window.innerWidth >= 880 : true,
    optionsOpen: false,
    folderModal: null,
    activeJobId: null,
    activeJobStatus: null,
    activeJobCursor: 0,
    activeStartedAt: '',
    activeProgress: null,
    activityLogOpen: false,
    liveEvents: [],
    pendingPlan: null,
    lang: loadSavedLang(),
    composerTask: '',
    composerFiles: '',
    composerSpec: '',
    composerTarget: '',
    composerOutput: '',
    composerOverwrite: false,
    composerLogFile: '',
    showNewPlanForm: false,
    newPlanName: '',
    newPlanPhases: 3,
    diffModal: null,
    guideModal: { open: false, tab: 'start' },
    modelsModalOpen: false,
    showTips: false,
    toast: null,
    capabilities,
  };
}
