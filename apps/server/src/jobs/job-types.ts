export type JobQuestion = {
  id: string;
  text: string;
  askedAt: number;
  options?: Array<string>;
  multiple?: boolean;
};

export type JobAsked = {
  agentId: string;
  kind: string;
  label: string;
  name: string;
  question: JobQuestion;
  turn: Array<string>;
};

export type TurnWork = {
  open: boolean;
  reports: Array<string>;
  error?: string;
};

export type JobAnswer = {
  agentId: string;
  kind: string;
  name: string;
  entryId: string;
  preview: string;
  eventId: string;
};
