import { getKnownLocaleLabels, N_, tr, type MessageKey } from "../../shared/i18n";
import { PLAYBACK_BUTTONS } from "../../shared/model/playbackControls";

export const SETTING_GROUP_TITLES = {
  general: N_("settings.group.general"),
  playback: N_("settings.group.playback"),
  sources: N_("nav.sources"),
  network: N_("settings.group.network"),
  storage: N_("settings.group.storage"),
  about: N_("settings.group.about"),
  phGeneral: N_("settings.group.phGeneral"),
  phSpareA: N_("settings.group.phSpareA"),
  phSpareB: N_("settings.group.phSpareB"),
  phSpareC: N_("settings.group.phSpareC"),
  phSpareD: N_("settings.group.phSpareD"),
  phSpareE: N_("settings.group.phSpareE"),
} as const;

export type SettingGroup = keyof typeof SETTING_GROUP_TITLES;

export const SETTING_GROUPS: readonly SettingGroup[] = [
  "general",
  "playback",
  "sources",
  "network",
  "storage",
  "about",
  "phGeneral",
  "phSpareA",
  "phSpareB",
  "phSpareC",
  "phSpareD",
  "phSpareE",
];

export type SettingsSearchEnv = {
  isMobile: boolean;
  hasLines: boolean;
  hasPictureEnhance: boolean;
  hasAmbientGlow: boolean;
  hasBalanceVolume: boolean;
  hasUiStyle: boolean;
  hasDynamicColor: boolean;
  hasAutoPip: boolean;
};

type KeywordSpec = {
  localized: readonly MessageKey[];
  raw?: readonly string[];
};

const BASE_KEYWORDS: Record<SettingGroup, KeywordSpec> = {
  general: {
    localized: [
      N_("settings.group.general"),
      N_("settings.appearanceMode"),
      N_("settings.theme"),
      N_("settings.auto"),
      N_("settings.light"),
      N_("settings.dark"),
      N_("settings.startupPage"),
    ],
  },
  playback: {
    localized: [
      N_("settings.group.playback"),
      N_("settings.skipIntroOutro"),
      N_("settings.muteOnStartup"),
      N_("common.mute"),
      N_("feed.preferHd"),
      N_("settings.backgroundPlay"),
      N_("settings.skipIntro"),
      N_("settings.skipOutro"),
      N_("settings.autoHideIdlePlaybackControls"),
      N_("settings.fadeTransparency"),
      N_("settings.group.content"),
      N_("content.contentFiltering"),
      N_("content.hideUntaggedVideos"),
      N_("content.showPlayerTags"),
      N_("content.addBlockedTag"),
      N_("common.blockedTags"),
      N_("content.blockedTags"),
    ],
    raw: ["HEVC"],
  },
  sources: {
    localized: [
      N_("nav.sources"),
    ],
  },
  network: {
    localized: [
      N_("settings.group.network"),
      N_("settings.network"),
    ],
    raw: ["Wi-Fi"],
  },
  storage: {
    localized: [
      N_("settings.group.storage"),
      N_("settings.cacheLimit"),
      N_("settings.coverCacheLimit"),
      N_("settings.coverCacheCount"),
      N_("settings.clearCache"),
      N_("settings.siteCookies"),
      N_("source.siteAccess"),
      N_("settings.unlimited"),
      // WebDAV（仅 Android，位于存储）
      N_("webdav.title"),
      N_("webdav.desc"),
      N_("webdav.serverUrl"),
      N_("webdav.remoteDir"),
      N_("webdav.username"),
      N_("webdav.password"),
      N_("webdav.allowInvalidCerts"),
      N_("webdav.syncHistory"),
      N_("webdav.save"),
      N_("webdav.testConnection"),
      N_("webdav.uploadNow"),
      N_("webdav.restoreNow"),
      N_("webdav.lastSync"),
    ],
    raw: [
      "DNS", "HTTP", "Cookie", "Cookies",
      "封面缓存", "封面", "收藏封面", "历史封面", "cover cache", "covers", "cache",
      // WebDAV 别名（大小写/中英文）
      "webdav", "dav", "backup", "restore", "sync",
      "备份", "恢复", "同步", "观看历史", "自签证书", "远端目录", "服务器地址", "合并",
    ],
  },
  about: {
    localized: [
      N_("settings.group.about"),
      N_("settings.aboutHghubx"),
    ],
    raw: ["HGhubX", "HGhubZ"],
  },
  phGeneral: {
    localized: [
      N_("settings.group.phGeneral"),
      N_("settings.hapticFeedback"),
      N_("settings.vibrationStrengthForButtonTapsAnd"),
      N_("settings.language.title"),
      N_("i18n.interfaceLanguage"),
      N_("settings.languagePack"),
    ],
  },
  phSpareA: {
    localized: [
      N_("settings.group.phSpareA"),
      N_("settings.group.diagnostics"),
      N_("settings.networkDiagnostics"),
      N_("settings.playbackDiagnosticLog"),
      N_("settings.exportDiagnosticLog"),
      N_("settings.logLimit"),
      N_("settings.clearLogs"),
      N_("settings.logStorageLocation"),
    ],
    raw: ["diagnostic", "diagnostics", "log", "logs", "诊断", "日志", "网络诊断", "播放诊断", "导出诊断", "导出日志", "日志上限", "清理日志", "日志存储位置"],
  },
  phSpareB: {
    localized: [
      N_("settings.group.phSpareB"),
      N_("settings.strictSecurityMode"),
      N_("settings.compatibilityMode"),
      N_("lan.title"),
      N_("lan.sendSources"),
      N_("lan.syncData"),
      N_("lan.handoffTitle"),
      N_("lan.qrAndManual"),
      N_("settings.connectTv"),
    ],
    raw: ["TV", "QR", "LAN", "手机同步", "连接 TV", "投屏", "接力", "strict", "安全模式"],
  },
  phSpareC: { localized: [N_("settings.group.phSpareC")] },
  phSpareD: { localized: [N_("settings.group.phSpareD")] },
  phSpareE: { localized: [N_("settings.group.phSpareE")] },
};

export function availableSettingGroups(_env: Pick<SettingsSearchEnv, "isMobile">): SettingGroup[] {
  return [...SETTING_GROUPS];
}

function groupHaystack(group: SettingGroup, env: SettingsSearchEnv, summary?: string): string {
  const spec = BASE_KEYWORDS[group];
  const parts: string[] = [
    ...spec.localized.map((key) => tr(key)),
    ...(spec.raw ?? []),
  ];
  if (group === "general") {
    if (env.hasUiStyle) {
      parts.push(
        tr(N_("settings.uiStyle")),
        tr(N_("settings.uiStyleMd3")),
        tr(N_("settings.uiStyleClassic")),
        "Material 3",
        "Material Design 3",
        "MD3",
        "iOS",
      );
    }
    if (env.hasDynamicColor) {
      parts.push(
        tr(N_("settings.dynamicColor")),
        tr(N_("settings.dynamicColorDesc")),
        tr(N_("settings.dynamicColorStyle")),
        tr(N_("settings.dynamicColorSpec")),
        "Material You",
        "MD3",
        "TonalSpot",
        "Neutral",
        "Vibrant",
        "Expressive",
        "Rainbow",
        "FruitSalad",
        "Monochrome",
        "Fidelity",
        "Content",
        "SPEC_2021",
        "SPEC_2025",
      );
    }
    parts.push(...getKnownLocaleLabels());
  }
  if (group === "playback") {
    if (env.isMobile) {
      parts.push(
        tr(N_("nav.sources")),
        tr(N_("settings.oledBurnInProtection")),
        "OLED",
        tr(N_("settings.group.controls")),
        tr(N_("settings.onScreenButtons")),
        tr(N_("settings.minimalView")),
        tr(N_("settings.restoreScreenButtons")),
        ...PLAYBACK_BUTTONS.map((button) => tr(button.label)),
      );
    }
    if (env.hasPictureEnhance) {
      parts.push(tr(N_("common.pictureEnhancement")), tr(N_("player.enhancementStrength")));
    }
    if (env.hasAmbientGlow) {
      parts.push(tr(N_("settings.ambientGlow")));
    }
    if (env.hasBalanceVolume) {
      parts.push(tr(N_("settings.balanceVolume")));
    }
    if (env.hasAutoPip) {
      parts.push(tr(N_("settings.autoPip")), "PiP");
    }
  }
  if (group === "sources" && env.hasLines) {
    parts.push(
      tr(N_("settings.playbackLine")),
      tr(N_("settings.autoLineSelection")),
      tr(N_("network.mirrorLines")),
      tr(N_("network.customMirror")),
      tr(N_("common.switchLine")),
    );
  }
  if (summary) parts.push(summary);
  return parts.join("\n").toLowerCase();
}

export function matchSettingGroups(
  query: string,
  env: SettingsSearchEnv,
  summaries?: Partial<Record<SettingGroup, string>>,
): SettingGroup[] {
  const groups = availableSettingGroups(env);
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return groups;
  return groups.filter((group) => {
    const haystack = groupHaystack(group, env, summaries?.[group]);
    return tokens.every((token) => haystack.includes(token));
  });
}

/** 移动端：查询命中「播放控件」子栏目（画面按钮开关/极简·恢复/小标题）时应自动展开该折叠区并定位。 */
export function matchesPlaybackControlSearch(query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const labels = [
    tr(N_("settings.group.controls")),
    tr(N_("settings.onScreenButtons")),
    tr(N_("settings.hiddenButtonsAvailableInMore")),
    tr(N_("settings.minimalView")),
    tr(N_("settings.restoreScreenButtons")),
    ...PLAYBACK_BUTTONS.map((button) => tr(button.label)),
    ...PLAYBACK_BUTTONS.map((button) => tr(button.hint)),
  ].join("\n").toLowerCase();
  return tokens.every((token) => labels.includes(token));
}

/** 移动端：查询命中「WebDAV」子项（仅 Android、存储与诊断内）时应自动展开 WebDAV 伸缩卡片并定位。 */
export function matchesWebdavSearch(query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const labels = [
    N_("webdav.title"), N_("webdav.desc"), N_("webdav.serverUrl"), N_("webdav.remoteDir"),
    N_("webdav.username"), N_("webdav.password"), N_("webdav.allowInvalidCerts"), N_("webdav.syncHistory"),
    N_("webdav.save"), N_("webdav.testConnection"), N_("webdav.uploadNow"), N_("webdav.restoreNow"),
    N_("webdav.lastSync"),
  ].map((k) => tr(k))
    .concat([
      "webdav", "dav", "backup", "restore", "sync",
      "备份", "恢复", "同步", "观看历史", "自签证书", "远端目录", "服务器地址", "合并",
    ])
    .join("\n").toLowerCase();
  return tokens.every((token) => labels.includes(token));
}

/** 移动端：查询命中「诊断与日志」或其子项（网络诊断/播放诊断日志/导出诊断日志/日志上限/清理日志）时自动展开该伸缩栏并定位（仅 Android）。 */
export function matchesDiagnosticsSearch(query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const labels = [
    N_("settings.group.diagnostics"), N_("settings.networkDiagnostics"), N_("settings.runningDiagnostics"),
    N_("settings.playbackDiagnosticLog"), N_("settings.exportDiagnosticLog"), N_("settings.logLimit"),
    N_("settings.clearLogs"), N_("settings.logStorageLocation"), N_("settings.detailedLogsOn"), N_("settings.basicLogsOnly"),
  ].map((k) => tr(k))
    .concat([
      "diagnostic", "diagnostics", "log", "logs",
      "诊断", "日志", "网络诊断", "播放诊断", "导出诊断", "导出日志", "日志上限", "清理日志", "日志存储位置",
    ])
    .join("\n").toLowerCase();
  return tokens.every((token) => labels.includes(token));
}
