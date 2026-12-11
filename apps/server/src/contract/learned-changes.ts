import type {
  CHANGE_ACTIONS,
  ChangeActor,
  ChangeSource,
} from "../shared/domain";

export type LearnedChange = {
  id: string;
  agentId: string | null;
  actor: ChangeActor;
  target: "memory";
  targetId: string;
  action: (typeof CHANGE_ACTIONS)[number];
  before: string | null;
  after: string | null;
  source: ChangeSource | null;
  revertsId: string | null;
  createdAt: string;
};
