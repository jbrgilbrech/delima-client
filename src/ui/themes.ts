import { BookOpen, Monitor, Moon, Sun, Waves } from "lucide-react";
import type { ThemePreference } from "./types";

export const themeOptions: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  description: string;
  Icon: typeof Sun;
}> = [
  { value: "light", label: "Light", description: "Always use the light appearance", Icon: Sun },
  { value: "dark", label: "Dark", description: "Always use the dark appearance", Icon: Moon },
  { value: "paper", label: "Paper", description: "Warm ivory and amber", Icon: BookOpen },
  { value: "ocean", label: "Ocean", description: "Deep blue and cool teal", Icon: Waves },
  { value: "teams", label: "Teams", description: "Purple and soft gray, inspired by Microsoft Teams", Icon: Monitor },
  { value: "system", label: "System", description: "Match this device’s appearance", Icon: Monitor },
];
