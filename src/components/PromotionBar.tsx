import type { SiteContent } from '../data/siteContent';

export default function PromotionBar({ settings }: { settings: SiteContent['promoBar'] }) {
  if (!settings.enabled || !settings.text.trim()) return null;

  const style = { backgroundColor: settings.backgroundColor, color: settings.textColor };
  const content = <span className="block px-4 py-2 text-center text-sm font-semibold">{settings.text}</span>;
  let linkUrl = '';
  try {
    const candidate = new URL(settings.linkUrl);
    if (['https:', 'http:'].includes(candidate.protocol) && !candidate.username && !candidate.password) linkUrl = candidate.href;
  } catch {
    linkUrl = '';
  }

  return linkUrl
    ? <a href={linkUrl} target="_blank" rel="noreferrer" dir="rtl" style={style} className="block">{content}</a>
    : <div dir="rtl" style={style}>{content}</div>;
}
