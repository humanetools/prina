/**
 * The same address shows a different screen for a form type (76-IMPL): what visitors sent is read and
 * worked through, not edited and published. Everything else gets the ordinary content screens.
 */
import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import { ContentTypeKind, type ContentType } from "../../api/types";
import { useContentTypes } from "../../hooks/queries";

export function ByKind({ form, children }: { form(type: ContentType, id?: string): ReactNode; children: ReactNode }) {
  const { typeUid, id } = useParams<{ typeUid: string; id: string }>();
  const { data: types, isLoading } = useContentTypes();
  // until the types are known the kind is not — showing the content editor for a moment would flash its publish controls
  if (isLoading) return null;
  const type = types?.find((t) => t.uid === typeUid);
  return <>{type?.kind === ContentTypeKind.Form ? form(type, id) : children}</>;
}
