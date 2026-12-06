// Editing a string-list setting as table rows. Lines the form can't read as a
// row are kept exactly as written (and can be edited as text). The rows are
// read once: the form remounts its editors when it starts over.

import { useState } from 'react';
import { formatList, type ListItem, parseList } from '../../../shared/pihole-forms.js';
import { useForm, useStringList } from './form';

export function useListEditor<T>({
  path,
  parse,
  format,
  blank,
  isBlank,
}: {
  path: string;
  parse: (line: string) => T | null;
  format: (row: T) => string;
  blank: () => T;
  isBlank: (row: T) => boolean;
}) {
  const { set } = useForm();
  const lines = useStringList(path);
  const [items, setItems] = useState<ListItem<T>[]>(() => parseList(lines, parse));

  const update = (next: ListItem<T>[]) => {
    setItems(next);
    // Rows left empty are not written.
    set(path, formatList(next.filter((it) => !('row' in it && isBlank(it.row))), format));
  };
  return {
    items,
    add: () => {
      update([...items, { row: blank() }]);
    },
    // A line edited as text.
    addRaw: () => {
      update([...items, { raw: '' }]);
    },
    remove: (index: number) => {
      update(items.filter((_, n) => n !== index));
    },
    replace: (index: number, item: ListItem<T>) => {
      update(items.map((it, n) => (n === index ? item : it)));
    },
  };
}
