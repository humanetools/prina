/**
 * Pictures in rich text — a Media Library picture is kept as its id (`assetId`), so the text stays right when the
 * file is replaced and the library knows where it is used. The editor shows it, and the toolbar inserts, describes,
 * changes and removes it. What is stored is the server's `image` node (core richtext/schema.ts), nothing more.
 */
import { useState } from "react";
import { mergeAttributes, type Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import Image from "@tiptap/extension-image";
import { IconPhoto, IconPhotoEdit, IconPhotoPlus, IconTrash } from "@tabler/icons-react";
import type { Asset } from "../../../api/types";
import { useAsset } from "../../../hooks/queries";
import { AssetPickerModal } from "../../media/AssetPickerModal";
import { assetThumbUrl } from "../../media/AssetGrid";
import { showError } from "../../../components/common/ConfirmDialog";

function Picture({ node, selected }: NodeViewProps) {
  const { assetId, src, alt } = node.attrs as { assetId: string | null; src: string | null; alt: string | null };
  const { data: asset, isError } = useAsset(assetId ?? undefined);
  const url = assetId ? (asset ? assetThumbUrl(asset) : null) : src;
  return (
    <NodeViewWrapper className={selected ? "rt-image selected" : "rt-image"} data-drag-handle>
      {url
        ? <img src={url} alt={alt ?? ""} draggable={false} />
        : <span className="rt-image-none"><IconPhoto size="1.8rem" /> {isError ? "This picture is no longer in the library" : asset ? asset.filename : "Loading…"}</span>}
    </NodeViewWrapper>
  );
}

export const RichtextImage = Image.extend({
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: "" },
      assetId: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-asset-id"),
        renderHTML: (attrs) => (attrs.assetId ? { "data-asset-id": attrs.assetId as string } : {}),
      },
    };
  },
  // a library picture has no address of its own: cut and paste carries it by its id
  parseHTML() {
    return [{ tag: "img[data-asset-id]" }, ...(this.parent?.() ?? [])];
  },
  renderHTML({ HTMLAttributes }) {
    return ["img", mergeAttributes(HTMLAttributes)];
  },
  addNodeView() {
    return ReactNodeViewRenderer(Picture);
  },
});

const selectedImage = (editor: Editor) => {
  const { selection } = editor.state;
  return selection instanceof NodeSelection && selection.node.type.name === "image" ? { pos: selection.from, node: selection.node } : null;
};

/** At the cursor: an empty line becomes the picture, a line is split by it; a selected picture is followed by it */
export function insertImage(editor: Editor, asset: Pick<Asset, "id" | "alt">): void {
  const { state, view } = editor;
  const image = state.schema.nodes.image!.create({ assetId: asset.id, alt: asset.alt ?? "" });
  const { $from, empty } = state.selection;
  const tr = state.tr;
  const depth = $from.depth;
  if (selectedImage(editor)) tr.insert(state.selection.to, image);
  else if (empty && depth > 0 && $from.parent.type.name === "paragraph" && $from.parent.content.size === 0
    && $from.node(depth - 1).canReplaceWith($from.index(depth - 1), $from.index(depth - 1) + 1, image.type)) {
    tr.replaceWith($from.before(), $from.after(), image);
  } else tr.replaceSelectionWith(image);
  // left selected, so its description can be written right away
  let at = -1;
  tr.doc.descendants((n, pos) => { if (n === image) at = pos; return at < 0; });
  if (at >= 0) tr.setSelection(NodeSelection.create(tr.doc, at));
  view.dispatch(tr.scrollIntoView());
}

export function setImage(editor: Editor, attrs: { alt?: string; assetId?: string; src?: null }): void {
  const at = selectedImage(editor);
  if (!at) return;
  const tr = editor.state.tr;
  // attribute by attribute: replacing the node would drop the selection, and with it the box being typed in
  for (const [k, v] of Object.entries(attrs)) tr.setNodeAttribute(at.pos, k, v);
  editor.view.dispatch(tr);
}

export function ImageTools({ editor }: { editor: Editor }) {
  const [picking, setPicking] = useState<"insert" | "change" | null>(null);
  const image = selectedImage(editor)?.node;
  const pick = (asset: Asset) => {
    const mode = picking;
    setPicking(null);
    if (!asset.mime.startsWith("image/")) {
      void showError(new Error(`'${asset.filename}' is not a picture. Only pictures can stand in the text.`));
      return;
    }
    if (mode === "change") setImage(editor, { assetId: asset.id, src: null, alt: asset.alt ?? "" });
    else insertImage(editor, asset);
  };
  return (
    <>
      <button type="button" className="rt-btn" title="Insert a picture from the Media Library" aria-label="Insert picture" onClick={() => setPicking("insert")}>
        <IconPhotoPlus size="1.5rem" />
      </button>
      {image && (
        <span className="rt-image-tools">
          <input
            type="text" value={String(image.attrs.alt ?? "")} aria-label="Alt text" placeholder="Alt text — what the picture shows"
            onChange={(e) => setImage(editor, { alt: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); editor.commands.focus(); } }}
          />
          <button type="button" className="rt-btn" title="Change the picture" aria-label="Change picture" onClick={() => setPicking("change")}><IconPhotoEdit size="1.5rem" /></button>
          <button type="button" className="rt-btn danger" title="Remove the picture" aria-label="Remove picture" onClick={() => editor.chain().focus().deleteSelection().run()}><IconTrash size="1.5rem" /></button>
        </span>
      )}
      {picking && <AssetPickerModal onPick={pick} onClose={() => setPicking(null)} />}
    </>
  );
}
