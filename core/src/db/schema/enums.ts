import { pgEnum } from "drizzle-orm/pg-core";
import {
  ENTRY_STATUSES,
  ACTOR_TYPES,
} from "@prina/shared";

/** DB enums derive from the TS enums in @prina/shared — single source keeping both in sync */
export const entryStatusEnum = pgEnum(
  "entry_status",
  ENTRY_STATUSES as [string, ...string[]],
);
export const actorTypeEnum = pgEnum(
  "actor_type",
  ACTOR_TYPES as [string, ...string[]],
);
/**
 * The kinds the database stores: how many entries a type holds. A form type (76-IMPL) is stored as a
 * collection with `content_types.is_form` set — it is a kind to everyone who uses the API, and a column
 * here, because a column can be added by a migration that is safe to apply on the patch channel and an
 * enum value cannot.
 */
export const STORED_CONTENT_TYPE_KINDS = ["collection", "single"] as const;
export const contentTypeKindEnum = pgEnum(
  "content_type_kind",
  STORED_CONTENT_TYPE_KINDS as unknown as [string, ...string[]],
);
