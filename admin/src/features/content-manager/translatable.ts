/** What AI translation can touch, as the paths the server knows (05-IMPL) */
import { FieldType, type ComponentDef, type ContentTypeDefinition, type FieldDef } from "../../api/types";

/** One checkbox in the field list — key = index-free logical path the server understands */
export interface FieldRowDef {
  key: string;
  label: string;
  indent?: boolean;
}

const fieldLabel = (f: FieldDef) => f.label || f.name;

/** Leaves inside a component: text, richtext, media alt (matches the server walker) */
function componentLeafRows(
  parentKey: string,
  parentLabel: string,
  def: ContentTypeDefinition | undefined,
): FieldRowDef[] {
  const rows: FieldRowDef[] = [];
  for (const f of def?.fields ?? []) {
    if (f.type === FieldType.Text || f.type === FieldType.Richtext) {
      rows.push({ key: `${parentKey}.${f.name}`, label: `${parentLabel} › ${fieldLabel(f)}`, indent: true });
    } else if (f.type === FieldType.Media && (f as { altText?: boolean }).altText) {
      rows.push({ key: `${parentKey}.${f.name}`, label: `${parentLabel} › ${fieldLabel(f)} (alt text)`, indent: true });
    }
  }
  return rows;
}

/**
 * Everything translation can touch, as checkboxes — top-level text/richtext/media alt plus
 * the fields inside components and each dynamic-zone component (translation reaches them).
 */
export function buildFieldRows(
  definition: ContentTypeDefinition | undefined,
  components: ComponentDef[] | undefined,
): FieldRowDef[] {
  const byUid = new Map((components ?? []).map((c) => [c.uid, c.definition]));
  const rows: FieldRowDef[] = [];
  for (const f of definition?.fields ?? []) {
    if (f.type === FieldType.Text || f.type === FieldType.Richtext) {
      rows.push({ key: f.name, label: fieldLabel(f) });
    } else if (f.type === FieldType.Media && (f as { altText?: boolean }).altText) {
      rows.push({ key: f.name, label: `${fieldLabel(f)} (alt text)` });
    } else if (f.type === FieldType.Component) {
      rows.push(...componentLeafRows(f.name, fieldLabel(f), byUid.get((f as { component?: string }).component ?? "")));
    } else if (f.type === FieldType.DynamicZone) {
      for (const uid of (f as { components?: string[] }).components ?? []) {
        rows.push(...componentLeafRows(`${f.name}.${uid}`, `${fieldLabel(f)} › ${uid}`, byUid.get(uid)));
      }
    }
  }
  return rows;
}
