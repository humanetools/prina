import { useMemo } from "react";
/** React Query hooks — all data-fetching logic lives here (global rule: state/logic in hooks) */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { showError } from "../components/common/ConfirmDialog";
import type {
  Asset,
  AssetDetail,
  AssetFolderTree,
  ComponentDef,
  ContentTypeFolderTree,
  FolderTree,
  ContentTypeKind,
  LicenseState,
  McpToken,
  McpToolDef,
  TemplateGetResult,
  ContentType,
  Entry,
  EntryDetail,
  Locale,
  Paginated,
  Role,
  TaxonomyNode,
  TaxonomyRow,
  UserRow,
  Workflow,
  Workspace,
} from "../api/types";

export function useContentTypes() {
  return useQuery({
    queryKey: ["content-types"],
    queryFn: () => api<ContentType[]>("/api/content-types"),
  });
}

/**
 * The types that hold content — everything but form types (76-IMPL). A form type is not rendered, linked
 * to, published or read publicly, so the screens about those things (relation targets, the delivery
 * explorer, templates, Flow, knowledge, token grants per type) list these and not every type.
 */
export function useContentOnlyTypes() {
  const q = useContentTypes();
  const data = useMemo(() => q.data?.filter((t) => t.kind !== "form"), [q.data]);
  return { ...q, data };
}

/** Folder tree of one kind's content types (38-IMPL) — CTB / CM navigation */
export function useContentTypeFolderTree(kind: ContentTypeKind) {
  return useQuery({
    queryKey: ["content-type-folder-tree", kind],
    queryFn: () => api<ContentTypeFolderTree>(`/api/content-types/folder-tree?kind=${kind}`),
  });
}

/** Component folder tree (42-IMPL) — one namespace, same shape as the content-type trees */
export function useComponentFolderTree() {
  return useQuery({
    queryKey: ["component-folder-tree"],
    queryFn: () => api<FolderTree>("/api/components/folder-tree"),
  });
}

export function useComponents() {
  return useQuery({
    queryKey: ["components"],
    queryFn: () => api<ComponentDef[]>("/api/components"),
  });
}

export function useEntries(
  typeUid: string | undefined,
  params: Record<string, string>,
) {
  const qs = new URLSearchParams(params).toString();
  return useQuery({
    queryKey: ["entries", typeUid, qs],
    queryFn: () => api<Paginated<Entry>>(`/api/content/${typeUid}?${qs}`),
    // Keep the previous page on filter/search changes — no table flash, fewer re-renders
    placeholderData: (prev: Paginated<Entry> | undefined) => prev,
    enabled: !!typeUid,
  });
}

export function useEntry(typeUid: string | undefined, id: string | undefined) {
  return useQuery({
    queryKey: ["entry", typeUid, id],
    queryFn: () => api<EntryDetail>(`/api/content/${typeUid}/${id}`),
    enabled: !!typeUid && !!id,
  });
}

export function useDocumentEntries(typeUid?: string, documentId?: string) {
  return useQuery({
    queryKey: ["document", typeUid, documentId],
    queryFn: () => api<Entry[]>(`/api/content/${typeUid}/document/${documentId}`),
    enabled: !!typeUid && !!documentId,
  });
}



export function useLocales() {
  return useQuery({ queryKey: ["locales"], queryFn: () => api<Locale[]>("/api/locales") });
}

export function useRoles() {
  return useQuery({ queryKey: ["roles"], queryFn: () => api<Role[]>("/api/roles") });
}

export function useUsers() {
  return useQuery({ queryKey: ["users"], queryFn: () => api<UserRow[]>("/api/users") });
}

export function useWorkflow() {
  return useQuery({
    queryKey: ["workflow"],
    queryFn: () => api<Workflow>("/api/workflow"),
  });
}

export function useWorkspaces() {
  return useQuery({
    queryKey: ["workspaces"],
    queryFn: () => api<Workspace[]>("/api/workspaces"),
  });
}

export function useTaxonomies() {
  return useQuery({
    queryKey: ["taxonomies"],
    queryFn: () => api<TaxonomyRow[]>("/api/taxonomies"),
  });
}

export function useTaxonomyTree(uid?: string) {
  return useQuery({
    queryKey: ["taxonomy-tree", uid],
    queryFn: () => api<TaxonomyNode[]>(`/api/taxonomies/${uid}/tree`),
    enabled: !!uid,
  });
}


export function useAssets(params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString();
  return useQuery({
    queryKey: ["assets", qs],
    queryFn: () => api<Paginated<Asset>>(`/api/assets?${qs}`),
  });
}

export function useAssetFolders() {
  return useQuery({
    queryKey: ["asset-folders"],
    queryFn: () => api<string[]>("/api/assets/folders"),
  });
}

export function useAssetFolderTree() {
  return useQuery({
    queryKey: ["asset-folder-tree"],
    queryFn: () => api<AssetFolderTree>("/api/assets/folder-tree"),
  });
}

export function useAsset(id?: string) {
  return useQuery({
    queryKey: ["asset", id],
    queryFn: () => api<AssetDetail>(`/api/assets/${id}`),
    enabled: !!id,
  });
}

export function useMcpTokens() {
  return useQuery({
    queryKey: ["mcp-tokens"],
    queryFn: () => api<McpToken[]>("/api/mcp/tokens"),
  });
}

export function useMcpTools(plane: string) {
  return useQuery({
    queryKey: ["mcp-tools", plane],
    queryFn: () => api<McpToolDef[]>(`/api/mcp/tools?plane=${plane}`),
  });
}

export function useTemplate(typeUid?: string) {
  return useQuery({
    queryKey: ["template", typeUid],
    queryFn: () => api<TemplateGetResult>(`/api/templates/${typeUid}`),
    enabled: !!typeUid,
  });
}

/** Mutation + related-query invalidation helper */
export function useInvalidatingMutation<TInput, TOutput = unknown>(
  fn: (input: TInput) => Promise<TOutput>,
  invalidate: string[][],
  /** the screen shows `error` in place */
  { quiet = false }: { quiet?: boolean } = {},
) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of invalidate) void qc.invalidateQueries({ queryKey: key });
    },
  });
  // A failure the screen does not handle itself is still told: a button that does nothing reads as "it worked"
  const mutate: typeof m.mutate = (input, opts) =>
    m.mutate(input, opts?.onError || quiet ? opts : { ...opts, onError: (e) => void showError(e) });
  return { ...m, mutate };
}

/** License state (T8.3 unpatched banner) — the worker evaluates every 12h, so long staleness is fine */
export function useLicense() {
  return useQuery({
    queryKey: ["license"],
    queryFn: () => api<{ state: LicenseState | null }>("/api/license"),
    staleTime: 10 * 60 * 1000,
    refetchInterval: 30 * 60 * 1000,
  });
}

/** Webhooks of the workspace (70-IMPL) */
export function useWebhooks() {
  return useQuery({ queryKey: ["webhooks"], queryFn: () => api<import("../api/types").WebhookList>("/api/webhooks") });
}

/** Recent deliveries of one webhook — refreshed while the popup is open, so a retry shows without a reload */
export function useWebhookDeliveries(id: string) {
  return useQuery({
    queryKey: ["webhook-deliveries", id],
    queryFn: () => api<{ deliveries: import("../api/types").WebhookDelivery[] }>(`/api/webhooks/${id}/deliveries`),
    refetchInterval: 5000,
  });
}
