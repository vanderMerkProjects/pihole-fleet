import type { ReactNode } from 'react';

// Line icons on a 20 × 20 grid, drawn in the text colour. Decorative: the
// label next to an icon, or the button's aria-label, says what it is.
const SHAPES = {
  dashboard: <path d="M3 3h6v7H3zM11 3h6v4h-6zM11 9h6v8h-6zM3 12h6v5H3z" />,
  queries: <path d="M3 5h9M3 10h6M3 15h6M16.5 16.5 14.6 14.6M15.5 12.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z" />,
  resolver: <path d="M3 4h14v5H3zM3 11h14v5H3zM6 6.5h.01M6 13.5h.01M9.5 6.5H14M9.5 13.5H14" />,
  shield: <path d="M10 2.5 16.5 5v4.5c0 4-2.6 6.7-6.5 8-3.9-1.3-6.5-4-6.5-8V5zM7.5 10l1.8 1.8 3.4-3.6" />,
  list: <path d="M7 5h10M7 10h10M7 15h10M3 5h.01M3 10h.01M3 15h.01" />,
  groups: <path d="M10 3 17 6.5 10 10 3 6.5zM3 10l7 3.5L17 10M3 13.5 10 17l7-3.5" />,
  clients: <path d="M2.5 4h10v8h-10zM5 15.5h5M7.5 12v3.5M14.5 8h3v8.5h-3z" />,
  dns: <path d="M10 2.5v15M10 4h5.5L17 5.75 15.5 7.5H10M10 9H4.5L3 10.75 4.5 12.5H10" />,
  search: <path d="M13 13l4 4M14.5 8.75a5.75 5.75 0 1 1-11.5 0 5.75 5.75 0 0 1 11.5 0z" />,
  sync: <path d="M16.5 8A7 7 0 0 0 4 6.5L3 8M3 4v4h4M3.5 12A7 7 0 0 0 16 13.5l1-1.5M17 16v-4h-4" />,
  archive: <path d="M2.5 4h15v3.5h-15zM4 7.5V16h12V7.5M8 10.5h4" />,
  settings: <path d="M3 5.5h7M14 5.5h3M3 14.5h3M10 14.5h7M14 5.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM10 14.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0z" />,
  chip: <path d="M5.5 5.5h9v9h-9zM8 2.5v3M12 2.5v3M8 14.5v3M12 14.5v3M2.5 8h3M2.5 12h3M14.5 8h3M14.5 12h3" />,
  address: <path d="M3 4.5h14v11H3zM6 8h4M6 12h8M13.5 8h.01" />,
  tools: <path d="M12.5 3.2a4 4 0 0 0-4.6 5.4L3 13.5 6.5 17l4.9-4.9a4 4 0 0 0 5.4-4.6l-2.6 2.6-2.6-.7-.7-2.6z" />,
  bell: <path d="M5 13.5V9a5 5 0 0 1 10 0v4.5l1.5 1.5h-13zM8.5 17.5h3" />,
  file: <path d="M5 2.5h6.5L15.5 6.5v11H5zM11 2.5V7h4.5M7.5 10.5h5M7.5 13.5h5" />,
  network: <path d="M7.5 2.5h5v4h-5zM2.5 13.5h5v4h-5zM12.5 13.5h5v4h-5zM10 6.5V10M5 13.5V10h10v3.5" />,
  plug: <path d="M7 2.5v4M13 2.5v4M5 6.5h10V10a5 5 0 0 1-10 0zM10 15v2.5" />,
  clock: <path d="M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM10 6v4l2.5 2" />,
  code: <path d="M7 6 3 10l4 4M13 6l4 4-4 4" />,
  server: <path d="M4 2.5h12v15H4zM7 6h6M7 9h6M10 14h.01" />,
  lock: <path d="M4.5 9h11v8h-11zM7 9V6.5a3 3 0 0 1 6 0V9M10 12.5v1.5" />,
  key: <path d="M9.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0zM8.5 9.5l7.5 7.5M13 14l2-2M15 16l2-2" />,
  gauge: <path d="M3.5 15a7.5 7.5 0 1 1 13 0M10 11.5 13 7.5M10 11.5h.01" />,
  menu: <path d="M3 5h14M3 10h14M3 15h14" />,
  close: <path d="m5 5 10 10M15 5 5 15" />,
  check: <path d="m4 10.5 4 4 8-9" />,
  logout: <path d="M8 3H3.5v14H8M12.5 6.5 16 10l-3.5 3.5M16 10H7.5" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof SHAPES;
const byName = new Map<IconName, ReactNode>(Object.entries(SHAPES) as [IconName, ReactNode][]);

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      {byName.get(name)}
    </svg>
  );
}
