// Results: what linked accounts leave out or may have wrong. Informs; never blocks.

export function LinkedWarnings({ notices }: { notices: string[] }) {
  if (notices.length === 0) return null;
  return (
    <ul role="status" className="m-0 mb-4 px-4 py-3 list-none flex flex-col gap-1 text-[13px] text-warn bg-warn-bg border border-warn-banner-border rounded-lg">
      {notices.map(n => <li key={n}>{n}</li>)}
    </ul>
  );
}
