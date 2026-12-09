// Programmatic entry point for the reference dataset seeder and repeatable collaborative workload generator.
export { createRng, editingShard, type SeededRng } from './prng.ts';
export {
  buildPageOperations,
  buildSentence,
  planDataset,
  REFERENCE_DATASET,
  type DatasetCounts,
  type DatasetOptions,
  type DatasetPlan,
  type MemberPlan,
  type MemberRole,
  type PagePlan,
} from './plan.ts';
export { percentile, summarizeLatencies, type LatencySummary } from './stats.ts';
export {
  GotionClient,
  HttpError,
  poll,
  type HttpClientOptions,
  type PageTreeEntry,
  type WorkspaceMember,
} from './http.ts';
export {
  openCollaborator,
  type AckRecord,
  type Collaborator,
  type CollaboratorOptions,
  type LifecycleEvent,
  type RelayedRecord,
} from './collaborator.ts';
export {
  seedDataset,
  type DatasetManifest,
  type SeededMember,
  type SeededPage,
  type SeedOptions,
  type SeedProgress,
  type SeedResult,
} from './seeder.ts';
export {
  canonicalPageState,
  createEditorSchedule,
  generateEdit,
  runWorkload,
  type EditMode,
  type EditorHandle,
  type EditorReport,
  type EditorSchedule,
  type HeadlessTimings,
  type PageWorkloadReport,
  type WorkloadActor,
  type WorkloadOptions,
  type WorkloadReport,
  type WorkloadResult,
} from './workload.ts';
export { CliUsageError, runCli } from './cli.ts';
