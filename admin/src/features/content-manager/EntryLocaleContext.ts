/** The language of the entry being edited — relation fields, however deep in a section, offer entries of the same one */
import { createContext } from "react";

export const EntryLocaleContext = createContext<string | null>(null);
