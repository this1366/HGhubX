import { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { isMobile, platform } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import { registerOverlayBack } from "../../shared/lib/back";
import { useEdgeSwipeBack } from "../../shared/ui/hooks/useEdgeSwipeBack";
import { IBack } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { useDialogFocusTrap } from "../../shared/ui/ios/dialogFocus";
import { DialogHeader, Modal } from "../../shared/ui/ui";
import "./about-view.css";

// 「关于 HGhubX」子页面：仅保留顶部返回标题栏与页面路由，正文展示内容已全部清空。
// 组件外壳（portal、返回拦截、边缘滑动返回、焦点陷阱、open/wide 分支）保持不变，
// 确保点击「关于 HGhubX」仍能正常打开与返回，不会报错。
export default function AboutView({
  open,
  onClose,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  // 父级仍会传入该回调（用于打开「使用条款与免责声明」），此处正文已清空不再调用，保留于类型签名以兼容调用方。
  onOpenAgreement: () => void;
  wide: boolean;
}) {
  useLocale();
  const subpageRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  const mobileSubpage = open && isMobile && !wide;

  useEffect(() => {
    if (!mobileSubpage) return undefined;
    return registerOverlayBack(() => {
      const root = subpageRef.current;
      if (!root || root.closest("[inert]")) return false;
      onCloseRef.current();
      return true;
    }, () => false);
  }, [mobileSubpage]);

  useDialogFocusTrap(mobileSubpage, subpageRef, handleClose);
  useEdgeSwipeBack(subpageRef, mobileSubpage, handleClose);

  if (isMobile && !wide) {
    if (!open) return null;
    const host = document.getElementById("root") ?? document.body;
    return createPortal(
      <div
        ref={subpageRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr("settings.aboutHghubx")}
        tabIndex={-1}
        onKeyDown={(event) => event.stopPropagation()}
        className={`hg-about-subpage plat-${platform}`}
      >
        <header className="ios-subpage-header hg-about-subpage-header shrink-0">
          <div className="ios-subpage-bar hg-about-subpage-bar">
            <Button onClick={onClose} aria-label={tr("common.back")} className="ios-nav-btn hg-about-back-btn">
              <IBack size={20} />
            </Button>
            <h1 className="hg-about-subpage-title">{tr("settings.aboutHghubx")}</h1>
            <span className="hg-about-subpage-spacer" aria-hidden="true" />
          </div>
        </header>
        <div className="hg-about-subpage-scroll scroll-y">
          <div className="hg-about-subpage-inner" />
        </div>
      </div>,
      host,
    );
  }

  return (
    <Modal label={tr("settings.aboutHghubx")} open={open} onClose={onClose} width={456}>
      <div className="hg-about-modal">
        <DialogHeader title={tr("settings.aboutHghubx")} onClose={onClose} />
        <div className="hg-about-modal-body scroll-y" />
      </div>
    </Modal>
  );
}
