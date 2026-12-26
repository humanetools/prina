// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Modal } from "../components/common/Modal";
import { installEscapeClose } from "./escape-close";

beforeAll(() => installEscapeClose());
afterEach(cleanup);

describe("Escape", () => {
  it("closes the popup that is open", () => {
    const onClose = vi.fn();
    render(<Modal title="One" onClose={onClose}>text</Modal>);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes only the one on top", () => {
    const under = vi.fn(), top = vi.fn();
    render(<><Modal title="Under" onClose={under}>a</Modal><Modal title="Top" onClose={top}>b</Modal></>);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(top).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
  });

  it("leaves the popup open when a control inside used the key itself", () => {
    const onClose = vi.fn();
    render(<Modal title="One" onClose={onClose}><input aria-label="list" onKeyDown={(e) => e.preventDefault()} /></Modal>);
    fireEvent.keyDown(screen.getByLabelText("list"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a drag that began inside the popup and ends outside still does not close it", () => {
    const onClose = vi.fn();
    render(<Modal title="One" onClose={onClose}>text</Modal>);
    const backdrop = document.querySelector(".modal-backdrop")!;
    fireEvent.mouseDown(screen.getByText("text"));
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
  });
});
