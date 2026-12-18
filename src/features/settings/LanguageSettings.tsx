import { useState } from "react";
import {
  BUILTIN_METAS,
  downloadAndApplyLocale,
  formatLocaleOptionSummary,
  getLocaleIndexLetter,
  getLocaleMeta,
  setLocale,
  tr,
  useLocaleCatalog,
} from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { ICheck } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import "./language-settings.css";

export default function LanguageSettings({ open = true }: { open?: boolean }) {
  const catalog = useLocaleCatalog();
  const toast = useToast();
  const [busyLocale, setBusyLocale] = useState<string | null>(null);

  const handleSwitch = async (code: string) => {
    if (busyLocale !== null) return;
    if (code === catalog.locale && !catalog.missingSavedLocale) return;
    setBusyLocale(code);
    try {
      await setLocale(code);
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : tr("i18n.loadFailed"), "info");
    } finally {
      setBusyLocale(null);
    }
  };

  const handleDownload = async (code: string) => {
    const ok = await downloadAndApplyLocale(code);
    if (!ok) {
      toast(tr("i18n.downloadFailed"), "info");
    }
  };

  const missingMeta = catalog.missingSavedLocale
    ? getLocaleMeta(catalog.missingSavedLocale)
    : null;

  return (
    <div className="hg-lang-section" aria-label={tr("i18n.interfaceLanguage")}>
      {missingMeta && catalog.missingSavedLocale && (
        <div className="hg-lang-recovery" role="status">
          <span>
            {catalog.autoRecovering
              ? tr("i18n.restoringLanguage", formatLocaleOptionSummary(missingMeta))
              : tr("i18n.previouslyUsedLanguageIsNotInstalled", formatLocaleOptionSummary(missingMeta))}
          </span>
          {!catalog.autoRecovering && (
            <Button
              type="button"
              className="hg-lang-act"
              onClick={() => void handleDownload(catalog.missingSavedLocale!)}
            >
              {tr("i18n.restoreLanguage")}
            </Button>
          )}
        </div>
      )}

      <div className="hg-lang-block">
        <div className="hg-lang-group-label">{tr("i18n.builtInLanguages")}</div>
        <div className="hg-lang-list" role="list" aria-label={tr("i18n.builtInLanguages")}>
          {BUILTIN_METAS.map((item) => {
            const active = catalog.locale === item.code;
            const recommended = catalog.recommendedLocale === item.code && !active;
            const indexLetter = getLocaleIndexLetter(item.englishName, item.code);
            const subParts = [
              item.label && item.label.toLowerCase() !== item.englishName.toLowerCase() ? item.label : "",
              item.code,
            ].filter(Boolean);
            return (
              <div key={item.code} role="listitem" className={`hg-lang-item${active ? " is-active" : ""}`}>
                <div className="hg-lang-row">
                  <Button
                    type="button"
                    className="hg-lang-main"
                    data-locale={item.code}
                    data-locale-state="builtin"
                    aria-pressed={active}
                    disabled={busyLocale !== null}
                    onClick={() => void handleSwitch(item.code)}
                  >
                    <span className="hg-lang-index" aria-hidden="true">{indexLetter}</span>
                    <span className="hg-lang-info">
                      <span className="hg-lang-name-row">
                        <span className="hg-lang-native">{item.englishName}</span>
                        {recommended && <span className="hg-lang-badge is-rec">{tr("common.recommended")}</span>}
                      </span>
                      {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                    </span>
                    <span className="hg-lang-status">
                      {active && (
                        <span className="hg-lang-active-mark">
                          <ICheck size={15} />
                          <span>{tr("common.active")}</span>
                        </span>
                      )}
                    </span>
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
