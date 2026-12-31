/** What the preview of an import shows, read once from the file. */
export type ImportSummary = {
  name: string;
  key: string;
  exportedAt: string;
  counts: {
    issues: number;
    comments: number;
    sprints: number;
    timeEntries: number;
    rules: number;
    pullRequests: number;
  };
  files: { count: number; bytes: number };
  /** Files that were on issues, but not put into the export. */
  filesNotExported: number;
  leadId: string;
  people: { id: string; name: string; email: string; issues: number }[];
};

export type ImportChoices = {
  name: string;
  key: string;
  /** Who each person of the file is here. Anyone it doesn't name becomes a placeholder. */
  people: Record<string, string>;
};
