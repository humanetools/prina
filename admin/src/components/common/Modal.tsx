import { useRef, type ReactNode } from "react";
import { IconX } from "@tabler/icons-react";

export function Modal({
  title,
  onClose,
  children,
  wide,
  className,
  headLead,
  headNote,
  headExtra,
}: {
  title: string;
  onClose(): void;
  children: ReactNode;
  wide?: boolean;
  /** a size and layout of its own */
  className?: string;
  /** Rendered in the head row before the title */
  headLead?: ReactNode;
  /** Small print right after the title */
  headNote?: ReactNode;
  /** Rendered in the head row between the title and the close button (right-aligned) */
  headExtra?: ReactNode;
}) {
  // Close on a press outside the window, not on a drag that ends there: selecting text past the window's
  // edge releases the mouse on the backdrop, and the browser reports that as a click on it.
  const pressedOutside = useRef(false);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => { pressedOutside.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        const outside = pressedOutside.current && e.target === e.currentTarget;
        // a disabled control reports no press: never leave an old one standing
        pressedOutside.current = false;
        if (outside) onClose();
      }}
    >
      <div
        className={`modal${wide ? " modal-wide" : ""}${className ? ` ${className}` : ""}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={title}
      >
        <div className="modal-head">
          {headLead || headNote ? <div className="modal-head-title">{headLead}<h3>{title}</h3>{headNote && <div className="modal-head-note">{headNote}</div>}</div> : <h3>{title}</h3>}
          {headExtra && <div className="modal-head-extra">{headExtra}</div>}
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">
            <IconX size="1.6rem" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
