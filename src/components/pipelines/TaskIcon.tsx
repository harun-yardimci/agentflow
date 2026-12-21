const paths = {
  alert: 'M12 3 2 21h20L12 3ZM12 9v5m0 3v.2',
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2ZM8 9h8m-8 4h5',
  brief: 'M5 3h10l4 4v14H5z M14 3v5h5M9 12h6m-6 4h4',
  branch: 'M6 3v12m0 0a3 3 0 1 0 .01 0M18 3a3 3 0 1 0 .01 0M18 9c0 6-8 3-12 6',
  settings: 'M3 7h4m6 0h8M3 17h9m6 0h3M10 4a3 3 0 1 0 .01 0M15 14a3 3 0 1 0 .01 0',
  copy: 'M9 9h11v12H9z M15 5V3H4v12h1',
  close: 'm6 6 12 12M6 18 18 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  steer: 'm3 11 18-8-8 18-2-8z M11 13 21 3',
  stop: 'M6 6h12v12H6z',
  retry: 'M3 11a9 9 0 1 1 2 7M3 4v7h7',
  attach: 'm20 11-8 8a6 6 0 0 1-9-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8',
  clock: 'M12 3a9 9 0 1 0 .01 0M12 7v5l3 2',
  check: 'm5 12 4 4L19 6',
  play: 'M6 4v16l13-8z',
};

export function TaskIcon({ name, className = 'size-4' }: { name: keyof typeof paths; className?: string }) {
  return (
    <svg aria-hidden="true" className={className} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
