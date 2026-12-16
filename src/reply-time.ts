// Reply labels are local; persisted timestamps remain absolute UTC instants.
const beijing = { timeZone: "Asia/Shanghai" } as const;
const day = new Intl.DateTimeFormat("en-CA", { ...beijing, year:"numeric", month:"2-digit", day:"2-digit" });
const clock = new Intl.DateTimeFormat("zh-CN", { ...beijing, hour:"numeric", minute:"2-digit", hourCycle:"h23" });

export function replyTimeLabel(instant: string, now: number = Date.now()): string {
  const at = new Date(instant);
  const parts = clock.formatToParts(at);
  const time = Number(parts.find(item => item.type === "hour")!.value) + ":" + parts.find(item => item.type === "minute")!.value;
  const d = day.format(at), today = day.format(now);
  if (d === today) return time;
  if (d === day.format(now + 86_400_000)) return "明天 " + time;
  const [year, month, date] = d.split("-");
  return (year === today.slice(0,4) ? "" : year + "年") + Number(month) + "月" + Number(date) + "日 " + time;
}
