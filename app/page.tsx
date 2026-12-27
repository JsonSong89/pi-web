import { Suspense } from "react";
import { HubShell } from "@/components/HubShell";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  return (
    <Suspense>
      <I18nProvider waitForLocale>
        <HubShell />
      </I18nProvider>
    </Suspense>
  );
}
