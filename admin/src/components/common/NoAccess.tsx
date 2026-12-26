/** A screen this account has no right to — said plainly, instead of an empty list that looks like "nothing here" */
import { IconLock } from "@tabler/icons-react";

export function NoAccess({ title }: { title: string }) {
  return (
    <>
      <div className="page-head"><h1>{title}</h1></div>
      <div className="no-access" role="status">
        <IconLock size="2rem" stroke={1.6} />
        <div>
          <strong>You don't have permission to view this page</strong>
          <span>Ask an administrator of this workspace to change your role.</span>
        </div>
      </div>
    </>
  );
}
