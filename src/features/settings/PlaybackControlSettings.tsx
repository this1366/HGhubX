import { useState, type ReactNode } from "react";
import { tr } from "../../shared/i18n";
import {
  isPlaybackButtonAlwaysVisible,
  MINIMAL_HIDDEN_PLAYBACK_BUTTONS,
  PLAYBACK_BUTTONS,
  type PlaybackButton,
} from "../../shared/model/playbackControls";
import { usePreferences } from "../../shared/model/store";
import { IBoltF, IChevR, IClock, IComment, IExpand, IFilm, IHeart, IList, ILockF, IMore, INext, ISettings, IStar, IVertSwap, IVolMute, IHome } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import "../../styles/playback-controls.css";

const ICONS: Record<PlaybackButton, ReactNode> = {
  like: <IHeart size={16} />,
  favorite: <IStar size={16} />,
  comments: <IComment size={16} />,
  download: (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v11" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </svg>
  ),
  settings: <IMore size={16} />,
  mute: <IVolMute size={16} />,
  episodePicker: <IList size={16} />,
  swipeEpisode: <IVertSwap size={16} />,
  skipSeries: <INext size={16} />,
  skipIntroOutro: <IClock size={16} />,
  backgroundPlay: <IHome size={16} />,
  fullscreen: <IExpand size={16} />,
  rate: <IBoltF size={16} />,
  preferHd: <IFilm size={16} />,
  lockControls: <ILockF size={16} />,
};

/**
 * Independent mobile on-screen button customizer across Android, iOS, and mobile HarmonyOS.
 * 「更多」(`settings`) is locked non-hideable so hidden actions stay reachable inside the Quick Control Center.
 */
export default function PlaybackControlSettings({ forceOpen = false }: { forceOpen?: boolean }) {
  const { hiddenPlaybackButtons, setHiddenPlaybackButtons } = usePreferences();
  const [open, setOpen] = useState(false);
  const expanded = open || forceOpen;
  const hidden = new Set(hiddenPlaybackButtons);
  const isMinimalPreset = MINIMAL_HIDDEN_PLAYBACK_BUTTONS.every(id => hidden.has(id))
    && hidden.size === MINIMAL_HIDDEN_PLAYBACK_BUTTONS.length;

  const setScreenVisible = (id: PlaybackButton, visible: boolean) => {
    if (isPlaybackButtonAlwaysVisible(id)) return;
    const next = new Set(hiddenPlaybackButtons);
    if (visible) next.delete(id); else next.add(id);
    setHiddenPlaybackButtons([...next]);
  };

  return <div className="playback-control-settings">
    <Button type="button" className="ios-settings-row ios-playback-controls-toggle text-left pressable" aria-expanded={expanded} onClick={() => setOpen(value => !value)}>
      <span className="ios-setting-icon" aria-hidden="true"><ISettings size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("settings.group.controls")}</div>
        <div className="text-[12px] text-mut">{tr("settings.onScreenButtons")}</div>
      </div>
      <IChevR size={15} aria-hidden="true" className="text-mut ios-settings-chevron" />
    </Button>
    <div className="playback-control-panel" hidden={!expanded}>
    <div className="playback-control-heading space-y-0.5">
      <div className="text-[13px] font-medium text-mut">{tr("settings.onScreenButtons")}</div>
      <p className="text-[12px] text-dim leading-snug">{tr("settings.hiddenButtonsAvailableInMore")}</p>
    </div>
    {PLAYBACK_BUTTONS.filter(b => b.id === "settings").map(button => {
      const locked = isPlaybackButtonAlwaysVisible(button.id);
      const visible = locked || !hidden.has(button.id);
      return <div className="ios-settings-row playback-control-setting" key={button.id} data-playback-control-id={button.id}>
        <span className="ios-setting-icon" aria-hidden="true">{ICONS[button.id]}</span>
        <div className="flex-1 min-w-0">
          <div className="playback-control-label-row text-[14px] text-on">
            <span>{tr(button.label)}</span>
            {locked && <span className="playback-control-locked-badge">{tr("settings.pinned")}</span>}
          </div>
          <div className="playback-control-hint text-[12px] text-mut">{tr(button.hint)}</div>
        </div>
        <Toggle
          desktop
          on={visible}
          disabled={locked}
          onChange={value => setScreenVisible(button.id, value)}
          label={tr("settings.showOnScreen", tr(button.label))}
        />
      </div>;
    })}
    <div className="playback-control-actions">
      <Button
        variant="secondary"
        className="min-h-[44px] flex-1"
        disabled={isMinimalPreset}
        onClick={() => setHiddenPlaybackButtons([...MINIMAL_HIDDEN_PLAYBACK_BUTTONS])}
      >
        {tr("settings.minimalView")}
      </Button>
      <Button
        variant="secondary"
        className="min-h-[44px] flex-1"
        disabled={hidden.size === 0}
        onClick={() => setHiddenPlaybackButtons([])}
      >
        {tr("settings.restoreScreenButtons")}
      </Button>
      </div>
    </div>
  </div>;
}
