/**
 * When a row last changed, the way a chat list says it: today "3:12 pm",
 * yesterday "Yesterday", this week the weekday, else "Dec 3", and in another
 * year "Dec 3, 2025". One formatter for the app page's rows and the followed
 * words' times (WP-80), in a file neither of them owns.
 */
export function harnessTimeLabel(
  value: string | null,
  now = new Date(),
): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const startOfDay = (each: Date) =>
    new Date(each.getFullYear(), each.getMonth(), each.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days <= 0) {
    const hours = date.getHours();
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "am" : "pm"}`;
  }
  if (days === 1) return "Yesterday";
  if (days < 7) return date.toLocaleDateString("en-US", { weekday: "long" });
  // Another year carries its year: "Dec 3, 2025".
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}
