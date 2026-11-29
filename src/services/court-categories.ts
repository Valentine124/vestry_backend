export const COURT_INCOME_CATEGORIES = [
  { key: "PLATE_OFFERING", label: "Plate offering" },
  { key: "FREEWILL_OFFERING", label: "Freewill offering" },
  { key: "TITHE", label: "Tithe" },
  { key: "SPECIAL_THANKSGIVING", label: "Special thanksgiving" },
  { key: "MIDWEEK_SERVICE", label: "Mid-week service" },
  { key: "SUNDAY_SCHOOL", label: "Sunday School" },
  { key: "OTHERS", label: "Others" },
] as const;

export type CourtIncomeCategoryKey = (typeof COURT_INCOME_CATEGORIES)[number]["key"];

const categoryAliases: Record<CourtIncomeCategoryKey, readonly string[]> = {
  PLATE_OFFERING: ["plate", "plate offering"],
  FREEWILL_OFFERING: ["freewill", "freewill offering", "free will", "free will offering"],
  TITHE: ["tithe", "tithes"],
  SPECIAL_THANKSGIVING: ["special thanksgiving", "special thanksgivings"],
  MIDWEEK_SERVICE: ["mid-week service", "mid week service", "midweek service"],
  SUNDAY_SCHOOL: ["sunday school", "sunday school service"],
  OTHERS: ["other", "others"],
};

export function resolveCourtIncomeCategory(category: string): CourtIncomeCategoryKey | null {
  const normalized = category.trim().toLocaleLowerCase("en-NG").replace(/\s+/g, " ");
  for (const [key, aliases] of Object.entries(categoryAliases) as Array<[CourtIncomeCategoryKey, readonly string[]]>) {
    if (aliases.includes(normalized)) return key;
  }
  return null;
}
