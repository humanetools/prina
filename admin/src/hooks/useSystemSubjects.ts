/** The system rows of the role matrix — the knowledge-base ones (92-IMPL) only in a workspace that is one */
import { SystemSubjects } from "../api/types";
import { useWorkspaceSlug } from "../api/client";
import { useWorkspaces } from "./queries";

export function useSystemSubjects(): Array<[label: string, key: string]> {
  const slug = useWorkspaceSlug();
  const kind = useWorkspaces().data?.find((w) => w.slug === slug)?.settings?.kind;
  return Object.entries(SystemSubjects).filter(([, key]) => kind === "kb" || !key.startsWith("system:kb_"));
}
