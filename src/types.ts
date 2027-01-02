export type QuestionType = 'single-choice' | 'multiple-choice' | 'fill-in-blank' | 'true-false' | 'subjective';

export interface Question {
  id: string;
  type: QuestionType;
  question: string;
  content?: string;
  options?: Array<{ id: string; content: string }>;
  correctAnswer: string | string[] | AnswerWithImages;
  score: number;
  category: string;
  difficulty: 'easy' | 'medium' | 'hard';
  explanation?: string;
  allowDisorder?: boolean;
  images?: string[];
}

export interface Exam {
  id: string;
  name: string;
  description: string;
  questions: Question[];
  timeLimit: number;
  totalScore: number;
  category: string;
  difficulty: 'easy' | 'medium' | 'hard';
  createdAt: string;
  updatedAt: string;
}

export interface QuestionResult {
  studyExplanation?: string;
  questionId?: string;
  question?: string;
  userAnswer?: string | string[];
  correctAnswer?: string | string[] | AnswerWithImages;
  answer?: string | string[];
  isCorrect: number;
  score: number;
  maxScore?: number;
  explanation?: string;
  aiFeedback?: string;
  aiExplanation?: string;
  gradingMode?: 'ai' | 'fixed' | 'ai-fallback';
  isConfirmed?: boolean;
  blankResults?: BlankResult[];
}

export interface UserAnswer {
  questionId?: string;
  answer: string | string[];
  answerImages?: string[];
  isCorrect?: boolean | number;
  score?: number;
  blankResults?: BlankResult[];
  aiFeedback?: string;
  aiExplanation?: string;
  gradingMode?: 'ai' | 'fixed' | 'ai-fallback';
}

export interface ExamResult {
  examId: string;
  examName: string;
  score: number;
  totalScore: number;
  correctCount: number;
  totalCount: number;
  timeSpent: number;
  answers: UserAnswer[];
  questionResults: QuestionResult[];
  submittedAt: string;
}

export interface ExamRecord {
  id: string;
  examId: string;
  examName: string;
  bankName?: string;
  bankId?: string;
  score: number;
  totalScore: number;
  maxScore?: number;
  correctCount: number;
  wrongCount: number;
  unansweredCount: number;
  timeSpent: number;
  duration?: number;
  answers: UserAnswer[];
  questions: Question[];
  submittedAt: string;
  finishedAt?: string;
  startedAt?: string;
  gradingMode?: 'fixed' | 'ai';
  gradingProvider?: GradingProvider;
  percentage?: number;
  aiEvaluation?: string;
}

export type GradingProvider = 'api' | 'fixed';

export type GradingMode = 'fixed' | 'ai';

export interface BlankResult {
  userAnswer: string;
  correctAnswer: string;
  isCorrect: boolean;
}

/** 统一的对/错/部分正确/未答统计（Result、Records、recordStore 共用） */
export interface AutomationStats {
  correct: number;
  partial: number;
  wrong: number;
  unanswered: number;
  total: number;
}

export interface QuestionBank {
  id: string;
  name: string;
  description?: string;
  questions: Question[];
  createdAt: string;
  updatedAt: string;
  sourceSha?: string;
  sourceFilename?: string;
  sourceBankId?: string;
  sourceUpdatedAt?: string;
  sourceType?: 'system' | 'user';
  images?: BankImageInfo[];
}

export interface BankImageInfo {
  filename: string;
  sha: string;
}

export interface BankIndexItem {
  bankId?: string;
  updatedAt?: string;
  sourceAliases?: string[];
  mirrors?: Array<Pick<BankIndexItem, 'downloadUrl' | 'imagePath' | 'sourceId' | 'sourceName'>>;
  sourceId?: string;
  sourceName?: string;
  name: string;
  filename: string;
  downloadUrl: string;
  imagePath?: string;
  sha: string;
  images?: BankImageInfo[];
}

export interface BankIndex {
  systemBanks: BankIndexItem[];
  userBanks: BankIndexItem[];
}

export interface JsonQuestionData {
  id?: string;
  type: string;
  question: string;
  content?: string;
  options?: Array<{ id: string; content: string }>;
  correctAnswer: string | string[] | AnswerWithImages;
  score?: number;
  category?: string;
  difficulty?: string;
  explanation?: string;
  allowDisorder?: boolean;
  images?: string[];
}

export interface JsonBankData {
  name: string;
  description?: string;
  questions: JsonQuestionData[];
}

export interface AnswerWithImages {
  text: string;
  images: string[];
}

export interface ExamState {
  examId?: string;
  examName?: string;
  bankId?: string;
  bankName?: string;
  questions: Question[];
  currentQuestionIndex?: number;
  currentIndex: number;
  answers: Map<string, string | string[]>;
  results: Map<string, QuestionResult>;
  status?: 'idle' | 'in-progress' | 'completed';
  startTime: number;
  endTime?: number;
  isFinished?: boolean;
}

export type QuestionStatus = 'unanswered' | 'answered' | 'marked' | 'correct' | 'incorrect';

export type PracticeMode = 'all' | 'wrong' | 'marked' | 'sequential' | 'view' | 'favorites' | 'common';

// ===== 值班表相关类型 =====

// 班次类型
export type DutyShiftType = 'morning' | 'noon' | 'night' | 'allday';

// 值班表中的一条班次记录（单个日期下的一个班次）
export interface DutyShift {
  id: string;
  date: string;           // YYYY-MM-DD
  shiftType: DutyShiftType; // 班次类型
  startTime?: string;     // HH:mm
  endTime?: string;       // HH:mm
  tasks: string[];        // 任务列表
  personInCharge?: string; // 负责人
  notes?: string;         // 备注
  group?: string;         // 班组：A/B/C/D，空字符串为长白班
  originGroup?: string;   // 人员交换后记录该人员原属班组：用于详情页"来源组→当班组"的跨组支援标识
  originDate?: string;   // 人员交换后记录该人员的交换来源日期（YYYY-MM-DD）：用于人员列表标明"换自哪天"
}

// 演练前的小方块标签：文字与颜色由排班表 JSON 提供，软件只解析显示
export interface DutyDrillBadge {
  text: string;
  color: string;
  border: string;
  background: string;
}

// 演练计划中的一项：某日期某班组对应的演练名称
export interface DutyDrill {
  date: string;   // YYYY-MM-DD
  group: string;  // 班组 A/B/C/D
  name: string;   // 演练名称
  badge?: DutyDrillBadge;
  scene?: string; // 演练场景详细说明
}

// 年度演练计划中的一项：某一周要开展的演练（每周 1-2 项，不区分班组）
export interface DutyWeekDrill {
  week: number;   // ISO 周次，如 47
  start: string;  // 该周周一 YYYY-MM-DD
  end: string;    // 该周周五 YYYY-MM-DD
  name: string;   // 演练名称（原表「演练名称」列，可能是多行共用的合并名称）
  scene?: string; // 具体演练场景（原表「演练场景」列，区分同名下的不同场景）
  major?: string; // 专业（电气 / 暖通 / 弱电 …）
}

// 岗位标签类型：巡检区域 / 保洁 / 做表 / 班内轮休；旧数据没有该字段，按巡检处理
export type DutyRolePostKind = 'patrol' | 'cleaning' | 'report' | 'rest';

// 岗位划分中的一项：标签名称 → 人员
export interface DutyRolePost {
  name: string;    // 标签名，如 (左)柴发+一层 / 做表 / 休息
  person: string;  // 该标签人员
  zoneId?: string; // 自动巡检分配时用于区分不同父级下的同名区域
  kind?: DutyRolePostKind;
}

// 某日期某班组的岗位划分（用于夜班多岗位分工显示）
export interface DutyRoleAssignment {
  manualFields?: string[]; // 明确调整的岗位及表头字段，缺省为旧版完整记录
  date: string;              // YYYY-MM-DD
  group: string;             // 班组 A/B/C/D
  shiftType: DutyShiftType;  // 表格班次信息；岗位显示按日期和班组匹配，不限制白夜班
  leader?: string;           // 值班长
  leaderLabel?: string;      // 可统一改写的岗位名；旧表默认“值班长”
  posts: DutyRolePost[];     // 岗位划分
}

export type DutyAnnotation = DutyDrill[] | DutyRoleAssignment | DutyShift[] | null;
/** 服务台记录的批复结果：提交者据此得知哪条通过、哪条被驳回。 */
export interface SharedDutyDecision {
  approval: string;
  /** 本次批复的唯一标记，同一审批单多次批复时用来只提示一次 */
  version: string;
  approved: string[];
  rejected: string[];
  at: number;
}
export interface SharedDutySnapshot {
  revision: number;
  entries: Record<string, { version: string; value: DutyAnnotation }>;
  decisions?: SharedDutyDecision[];
}
export interface SharedDutyBatch {
  id: string;
  changes: Record<string, { expected: string | null; value: DutyAnnotation; before?: DutyAnnotation; reference?: DutyAnnotation }>;
  /** 已提交管理员审核时的审批单 ID；存在时客户端不再重复上传这一批 */
  submitted?: string;
}
export interface SharedDutyState {
  snapshot?: SharedDutySnapshot;
  pending: SharedDutyBatch[];
  conflict?: boolean;
  error?: string;
  /** 已经处理过的批复结果（`approve-{审批单 ID}`），用于只提示一次 */
  decided?: string[];
}

/** 值班表操作记录的动作类型。 */
export type DutyLogAction =
  | 'patrol' | 'move-tag' | 'rename-tag' | 'drills' | 'roles' | 'swap'
  | 'import' | 'forecast' | 'download' | 'delete' | 'revert' | 'approve' | 'reject';

/** 值班表操作记录的审批/生效状态。 */
export type DutyLogStatus = 'applied' | 'pending' | 'approved' | 'rejected' | 'reverted' | 'cancelled';

/** 一条值班表操作记录：按变更 key 记录操作前后内容与审批结果，便于追溯和撤回。 */
export interface DutyLogEntry {
  id: string;
  /** 同一次用户操作产生的多条记录共用同一个 operationId */
  operationId: string;
  time: string;
  dutyId: string;
  dutyName: string;
  action: DutyLogAction;
  actionLabel: string;
  detail?: string;
  key?: string;
  before?: DutyAnnotation;
  after?: DutyAnnotation;
  status: DutyLogStatus;
  operator: string;
  operatorRole: 'admin' | 'member' | 'anonymous';
  batchId?: string;
  approvalId?: string;
  /** 管理员批复时间（秒） */
  reviewedAt?: number;
  revertedAt?: string;
  /** 撤回记录指向被撤回的原记录 */
  revertOf?: string;
  shared?: boolean;
  /** 删除操作保存的整表快照，用于撤回删除 */
  snapshot?: DutySchedule;
}

/** 岗位标签的一组颜色：文字、边框、底色 */
export interface DutyTagColorValue {
  color: string;
  border: string;
  background: string;
}

/** 岗位标签配色，随值班表 JSON 一起下发；缺省时用软件内置的一份 */
export interface DutyTagColors {
  light?: Record<string, DutyTagColorValue>;
  dark?: Record<string, DutyTagColorValue>;
}

/** 巡检区域树节点：可多层，只有最末层带权重，父节点仅用于聚合显示。 */
export interface DutyRuleZone {
  id: string;
  name: string;
  parentId?: string;
  weight?: number;
}

/** 白班 / 夜班的一个岗位标签；巡检标签可关联到区域的最末层节点。 */
export interface DutyRuleTag {
  id: string;
  name: string;
  kind: DutyRolePostKind;
  zoneId?: string;
  tagId?: string;
}

/** 演练名单中的一项。 */
export interface DutyRuleDrill {
  name: string;
  week?: number;
  scene?: string;
  major?: string;
}

/** 某班组的固定人员名单。 */
export interface DutyRuleRoster {
  group: string;
  leader?: string;
  members: string[];
}

/** 循环顺序：班组、值班长、岗位标签按这里列出的顺序轮换。 */
export interface DutyRuleRotation {
  anchorDate: string;
  groupOrder: string[];
  leaders: { white: string[]; night: string[] };
  posts: { white: string[]; night: string[] };
  /** 单个非巡检标签的轮换名单：标签名 → 按顺序轮换的人员名单 */
  assignees?: { white: Record<string, string[]>; night: Record<string, string[]> };
  /** 参与自动巡检区域分配的班组；留空表示全部班组参与。 */
  patrolGroups?: string[];
}

/** 值班规则：与服务端 `.{workbook}.rules.json` 侧车文件同构。 */
export interface DutyRules {
  schema: 1;
  zones: DutyRuleZone[];
  tagLibrary?: Array<{ id: string; name: string; kind: Exclude<DutyRolePostKind, 'patrol'> }>;
  shifts: { white: DutyRuleTag[]; night: DutyRuleTag[] };
  drills: DutyRuleDrill[];
  roster: DutyRuleRoster[];
  rotation: DutyRuleRotation;
  updatedAt: number;
}

// 一份值班表（可包含多天、多班次）
export interface DutySchedule {
  id: string;
  name: string;
  description?: string;
  shifts: DutyShift[];
  /** 表格自带的岗位标签配色，优先于软件内置配色 */
  tagColors?: DutyTagColors;
  drills?: DutyDrill[];   // 演练抽检计划（日期+班组→演练名称）
  weekDrills?: DutyWeekDrill[]; // 年度计划展开的周演练（每周 1-2 项，不区分班组）
  roles?: DutyRoleAssignment[]; // 岗位划分（日期+班组→岗位→人员）
  createdAt: string;
  updatedAt: string;
  sourceSha?: string;
  sourceFilename?: string;
  sourceType?: 'system' | 'user';
  /** 上次发布版本的演练数据：用于自动更新时识别用户自己改过的标注 */
  sourceDrills?: DutyDrill[];
  /** 上次发布版本的岗位划分：用于自动更新时识别用户自己改过的标注 */
  sourceRoles?: DutyRoleAssignment[];
  locallyEdited?: boolean;
  /** 本机上实际保存的编辑，关联到服务台时可转成共享标注。 */
  localDutyEdits?: Record<string, { before: DutyAnnotation; value: DutyAnnotation }>;
  sharedAnnotations?: SharedDutyState;
  /** 本地记录使用的解析器能力版本；低于当前版本时自动更新会重新下载补全新字段 */
  parsedVersion?: number;
}

// 索引文件中的一项（与 BankIndexItem 对应）
export interface DutyIndexItem {
  sourceId?: string;
  sourceName?: string;
  name: string;
  filename: string;
  downloadUrl: string;
  sha: string;
}

// 索引文件结构
export interface DutyIndex {
  systemDuties: DutyIndexItem[];
  userDuties: DutyIndexItem[];
}

// 用于本地 JSON 导入的原始数据结构
export interface JsonDutyShiftData {
  date: string;
  shiftType?: string;
  startTime?: string;
  endTime?: string;
  tasks?: string[];
  personInCharge?: string;
  notes?: string;
  group?: string;
}

export interface JsonDutyScheduleData {
  name: string;
  description?: string;
  shifts: JsonDutyShiftData[];
  /** 岗位标签配色，随表下发 */
  tagColors?: DutyTagColors;
  drills?: DutyDrill[];
  weekDrills?: DutyWeekDrill[];
  roles?: DutyRoleAssignment[];
}

// ===== 知识库相关类型 =====

// 知识库条目（导入的文档）
export interface KnowledgeItem {
  id: string;
  title: string;       // 标题
  category: string;    // 分类（专业领域）
  content: string;     // 正文内容
  createdAt: string;
  updatedAt: string;
  kind?: 'note';       // 由"帮我记"创建的汇总条目（同一分类只保留一个，记录追加写入）
}

// 知识库搜索数据源
export type KnowledgeSearchSource = 'knowledge' | 'questionBank' | 'combined' | 'ai';



