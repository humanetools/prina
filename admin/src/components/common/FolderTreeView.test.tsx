// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { FolderTreeView } from "./FolderTreeView";
import type { FolderNode } from "../../api/types";

const node = (name: string, parent: string | null = null): FolderNode => ({
  path: `${parent ?? ""}/${name}`,
  name,
  parent,
  count: 0,
});
// server order, deliberately not alphabetical
const ITEMS = [node("pages"), node("articles"), node("relation")];

function draw(sort?: "none" | "asc" | "desc") {
  render(
    <MemoryRouter>
      <FolderTreeView
        title="Collection Types"
        items={ITEMS}
        sort={sort}
        onCreate={async () => undefined}
        onRename={async () => undefined}
        onDelete={async () => undefined}
        leaves={() => null}
      />
    </MemoryRouter>,
  );
  const names = ITEMS.map((f) => f.name);
  return screen
    .getAllByText((_, el) => !!el && el.children.length === 0 && names.includes(el.textContent ?? ""))
    .map((el) => el.textContent);
}

afterEach(cleanup);

describe("FolderTreeView sort", () => {
  it("keeps the server order by default", () => {
    expect(draw()).toEqual(["pages", "articles", "relation"]);
  });

  it("orders folders by name with the group's sort toggle", () => {
    expect(draw("asc")).toEqual(["articles", "pages", "relation"]);
    cleanup();
    expect(draw("desc")).toEqual(["relation", "pages", "articles"]);
  });
});
