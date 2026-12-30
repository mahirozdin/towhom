// SPDX-License-Identifier: AGPL-3.0-only
// The look of a user's folder (P25.07): one of twelve icons, stored by its Lucide name, and one of the six account colours or none.
import type { IconShape } from '../../design/Icon';
import { bell, bookOpen, calendar, clock, code, fileText, folder, image, mail, paperclip, star, sun } from '../../design/icons/mail';

const SHAPES = {
  folder, mail, 'file-text': fileText, image, paperclip, calendar, clock, bell, star, 'book-open': bookOpen, code, sun,
} as const satisfies Record<string, IconShape>;
export type FolderIcon = keyof typeof SHAPES;

export const FOLDER_ICONS = Object.keys(SHAPES) as FolderIcon[];
/** 0 is none; the others are `--account-1` to `--account-6`. */
export const FOLDER_COLORS = [0, 1, 2, 3, 4, 5, 6] as const;

/** The icon of that name; one that only a newer app knows is a folder. */
export const folderShape = (name: string): IconShape => (Object.hasOwn(SHAPES, name) ? SHAPES[name as FolderIcon] : folder);
