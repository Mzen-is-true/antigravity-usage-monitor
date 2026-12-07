/**
 * @fileoverview Capsule docking, responsive width and floating-panel placement.
 */

import { createDisposableScope } from '../../../core/disposableScope.js';
import { PANEL_SCALE_FACTORS, normalizeClientFontScale } from '../../../core/appearance.js';
import { getElementContentWidth, getVisualTransformScale } from '../../../core/geometry.js';
import { patchAttr, patchClasses } from '../../../core/domPatch.js';
import { normalizePopoverWidth as normalizeClientPopoverWidth, normalizePopoverWidthMode as normalizeClientPopoverWidthMode, normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots, normalizePluginUpdateMode as normalizeClientUpdateMode } from '../../../../shared/settings-normalization.mjs';
import { isMacHostPlatform } from '../../../core/hostRoute.js';
import { computeCapsuleLayoutMode, findNativeTopRightAnchor, getLeftSidebarRightEdge, getRightSidebarLeftEdge, getRightSidebarLayoutElements, isIdeExtensionChatFrame, isImmediatelyBeforeNode, resolveActiveDockTarget } from '../overlayHostAnchors.js';

const FLOATING_CARD_WIDTH = 522;
const POPOVER_BASE_WIDTH = 540;
const POPOVER_MAX_AUTO_WIDTH = 960;
const MULTI_PANEL_WIDTH = 522;
const MULTI_PANEL_EMPTY_WIDTH = 256;


export function createOverlayPlacement({ capsuleHost, portalHost, capsuleBtn, multiBtn, topbarUpdateBtn, panels, theme, isDisposed, getTelemetry, resolveEffectiveShowMulti }) {
  const { popoverEl, hoverTipEl, multiPanelEl } = panels.elements;
  const { refreshActiveViewScrollbars, setPopoverOpen, setTooltipOpen, setMultiOpen } = panels;
  const { ensureWorkbenchThemeObserved } = theme;
  let layoutMode = 'wide';
  let observedTitlebar = null;
  let dockRafId = 0;
  let layoutRafId = 0;
  let lastHostBoundsSig = '';

  let patchedActionToolbar = null;
  let patchedActionToolbarPrevMargin = '';
  function restorePatchedActionToolbar() {
    if (!patchedActionToolbar) return;
    if (patchedActionToolbar.style) {
      patchedActionToolbar.style.marginLeft = patchedActionToolbarPrevMargin;
    }
    patchedActionToolbar = null;
    patchedActionToolbarPrevMargin = '';
  }

  function resolveRuntimeDockTarget() {
    return resolveActiveDockTarget({
      capsuleNode: capsuleHost,
      portalNode: portalHost,
      patchedNode: patchedActionToolbar,
    });
  }

  function isDockPlacementSynced(dock) {
    const curDockAttr = capsuleHost.getAttribute('data-dock');
    if (!capsuleHost.isConnected || !portalHost.isConnected) return false;
    if (!dock) {
      if (isIdeExtensionChatFrame()) {
        return curDockAttr === 'pending-composer' && capsuleHost.style.display === 'none';
      }
      return curDockAttr === 'fixed';
    }
    if (capsuleHost.style.display === 'none') return false;
    if (!dock.targetContainer?.contains?.(capsuleHost) || curDockAttr !== dock.kind) return false;
    if (dock.kind === 'composer') {
      if (dock.anchorNode) {
        if (!isImmediatelyBeforeNode(capsuleHost, dock.anchorNode)) return false;
      } else {
        const lastEl =
          dock.targetContainer.lastElementChild !== undefined
            ? dock.targetContainer.lastElementChild
            : dock.targetContainer.children?.[dock.targetContainer.children.length - 1] ||
              dock.targetContainer.lastChild;
        if (lastEl !== capsuleHost) return false;
      }
    }
    return true;
  }

  const isMac = () => isMacHostPlatform(getTelemetry());

  function updateFixedFallbackPosition() {
    const dockMode = capsuleHost.getAttribute('data-dock');
    if (dockMode === 'flow' || dockMode === 'ide-titlebar' || dockMode === 'composer') {
      capsuleHost.style.top = '';
      capsuleHost.style.right = '';
      return;
    }
    const vw = Number(window.innerWidth || 1280);
    const minRight = isMac() ? 12 : 144;
    let rightOffset = minRight;
    const anchor = findNativeTopRightAnchor();
    if (anchor?.getBoundingClientRect) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.left > 0 && r.left < vw) {
        rightOffset = Math.max(minRight, Math.ceil(vw - r.left + 6));
      }
    }
    capsuleHost.style.top = '7px';
    capsuleHost.style.right = `${rightOffset}px`;
  }

  function syncCapsuleOsAttr() {
    const nextOs = isMac() ? 'mac' : 'default';
    if (capsuleHost.getAttribute('data-os') !== nextOs) {
      patchAttr(capsuleHost, 'data-os', nextOs);
      if (capsuleHost.getAttribute('data-dock') === 'fixed') {
        updateFixedFallbackPosition();
      }
    }
  }

  function measureAvailableTitlebarWidth(dockTarget) {
    const titlebar = dockTarget?.titlebar || null;
    if (dockTarget?.kind === 'composer' && titlebar?.getBoundingClientRect) {
      const cRect = titlebar.getBoundingClientRect();
      const aRect = dockTarget.anchorNode?.getBoundingClientRect?.();
      if (cRect.width > 0) {
        const leftEdge =
          Number.isFinite(dockTarget.leftClusterRightEdge) &&
          dockTarget.leftClusterRightEdge > cRect.left + 12
            ? dockTarget.leftClusterRightEdge
            : cRect.left + 12;
        const leftOccupied = Math.max(12, leftEdge - cRect.left);
        if (aRect && aRect.width > 0) {
          const rightOccupied = Math.max(aRect.width + 8, cRect.right - aRect.left);
          return cRect.width - leftOccupied - rightOccupied - 16;
        }
        if (!dockTarget.anchorNode) {
          return cRect.width - leftOccupied - 28;
        }
      }
    }

    if (dockTarget?.kind === 'ide-titlebar' && titlebar?.getBoundingClientRect) {
      const tbRect = titlebar.getBoundingClientRect();
      if (tbRect.width > 0) {
        let leftContentWidth = 12;
        const leftGroup =
          titlebar.querySelector?.(':scope > .titlebar-left') ||
          titlebar.querySelector?.('.titlebar-left');
        if (leftGroup) {
          let leftSum = 0;
          if (typeof window.getComputedStyle === 'function') {
            leftSum += parseFloat(window.getComputedStyle(leftGroup).paddingLeft) || 0;
          }
          if (leftGroup.children) {
            for (const child of leftGroup.children) {
              if (child?.getBoundingClientRect) {
                leftSum += Math.max(0, child.getBoundingClientRect().width);
              }
            }
          }
          leftContentWidth = Math.min(Math.round(tbRect.width * 0.45), Math.max(12, leftSum));
        }

        let minCenterWidth = 0;
        const centerGroup =
          titlebar.querySelector?.(':scope > .titlebar-center') ||
          titlebar.querySelector?.('.titlebar-center');
        if (centerGroup?.getBoundingClientRect) {
          const cr = centerGroup.getBoundingClientRect();
          if (cr.width > 0 && cr.height > 0) {
            minCenterWidth = Math.min(220, Math.ceil(cr.width));
          }
        }

        let rightSiblingsWidth = 0;
        let hasVisibleWindowControls = false;
        const rightGroup = dockTarget.targetContainer;
        if (rightGroup?.children) {
          for (const child of rightGroup.children) {
            if (child === capsuleHost || !child?.getBoundingClientRect) continue;
            const cw = Math.max(0, child.getBoundingClientRect().width);
            rightSiblingsWidth += cw;
            if (cw > 0 && child.classList?.contains?.('window-controls-container')) {
              hasVisibleWindowControls = true;
            }
          }
        }
        if (navigator?.windowControlsOverlay?.visible) {
          const wcoRect = navigator.windowControlsOverlay.getTitlebarAreaRect?.();
          if (wcoRect && wcoRect.width > 0) {
            if (!hasVisibleWindowControls && tbRect.right > wcoRect.right + 4) {
              rightSiblingsWidth += tbRect.right - wcoRect.right;
            }
            const leftOverlayInset = wcoRect.left - tbRect.left;
            if (leftOverlayInset > leftContentWidth) {
              leftContentWidth = Math.min(
                Math.round(tbRect.width * 0.45),
                Math.ceil(leftOverlayInset)
              );
            }
          }
        }

        return tbRect.width - leftContentWidth - minCenterWidth - rightSiblingsWidth - 28;
      }
    }

    if (titlebar?.getBoundingClientRect) {
      const tbRect = titlebar.getBoundingClientRect();
      if (tbRect.width > 0) {
        const titleEl = titlebar.firstElementChild;
        const titleInner = titleEl?.firstElementChild;
        const macTrafficReserve = isMac() ? 80 : 168;
        const contentStart = titleInner?.getBoundingClientRect
          ? Math.max(8, titleInner.getBoundingClientRect().left - tbRect.left)
          : tbRect.left < macTrafficReserve
            ? macTrafficReserve - tbRect.left
            : 12;
        const minTitleWidth = 180;
        let siblingButtonsWidth = 64;
        let rightPad = 8;
        const rightGroup = capsuleHost.parentElement;
        if (rightGroup && rightGroup !== titlebar) {
          const auxOpen =
            typeof document.querySelector === 'function' &&
            Boolean(document.querySelector('[data-testid="aux-pane-sash"]'));
          const root =
            typeof document.querySelector === 'function'
              ? document.querySelector('div.h-screen.w-screen')
              : null;
          const rightClusterVar =
            root?.style?.getPropertyValue?.('--right-cluster-width')?.trim() || '';
          if (auxOpen) {
            rightPad = 8;
          } else if (rightClusterVar) {
            rightPad = Math.max(8, (parseFloat(rightClusterVar) || 44) - 4);
          } else if (typeof window.getComputedStyle === 'function') {
            rightPad = parseFloat(window.getComputedStyle(rightGroup).paddingRight) || 0;
          }
          if (rightGroup.children) {
            let sum = 0;
            for (const child of rightGroup.children) {
              if (child !== capsuleHost && child.getBoundingClientRect) {
                sum += child.getBoundingClientRect().width;
              }
            }
            if (sum > 0) siblingButtonsWidth = sum + 8;
          }
        }
        return tbRect.width - contentStart - minTitleWidth - rightPad - siblingButtonsWidth;
      }
    }
    if (window.innerWidth) {
      return window.innerWidth - 360;
    }
    return 320;
  }

  function resolveHorizontalBounds(vw, navRight, rightEdge) {
    const maxRight = rightEdge > 0 ? Math.min(vw - 12, rightEdge - 10) : vw - 12;
    // Preserve readable width by shifting over the navigation when the central pane is narrow.
    const preferredMinLeft = navRight > 0 ? Math.max(12, navRight + 12) : 12;
    const minLeft = Math.min(preferredMinLeft, Math.max(12, maxRight - 280));
    const availableWidth = Math.max(1, maxRight - minLeft);
    return { minLeft, maxRight, availableWidth };
  }

  function readHostBoundsSnapshot() {
    const vw = Number(window.innerWidth || 1280);
    const vh = Number(window.innerHeight || 800);
    const navRight = getLeftSidebarRightEdge(vw);
    const isIdeTitlebarDock = capsuleHost.getAttribute('data-dock') === 'ide-titlebar';
    const multiRightEdge = getRightSidebarLeftEdge(vw);
    const panelRightEdge = isIdeTitlebarDock
      ? getRightSidebarLeftEdge(vw, { nativeBrowserOnly: true })
      : multiRightEdge;
    return {
      vw,
      vh,
      navRight,
      multiRightEdge,
      panelRightEdge,
      sig: `${vw}|${vh}|${navRight}|${multiRightEdge}|${panelRightEdge}`,
    };
  }

  function positionFloatingElements() {
    if (isDisposed() || !capsuleBtn.getBoundingClientRect) return;
    const bRect = capsuleBtn.getBoundingClientRect();
    if (bRect.width === 0 && bRect.height === 0) return;
    const bounds = readHostBoundsSnapshot();
    const { vw, vh, navRight, multiRightEdge, panelRightEdge } = bounds;
    lastHostBoundsSig = bounds.sig;
    const multiBounds = resolveHorizontalBounds(vw, navRight, multiRightEdge);
    const panelBounds =
      panelRightEdge === multiRightEdge
        ? multiBounds
        : resolveHorizontalBounds(vw, navRight, panelRightEdge);
    const curSettings = getTelemetry()?.settings;
    const panelScale =
      PANEL_SCALE_FACTORS[normalizeClientFontScale(curSettings?.fontScale)] ?? 1;
    const defaultCardW = Math.min(
      Math.round(FLOATING_CARD_WIDTH * panelScale),
      Math.max(280, vw - 24)
    );
    const isDockComposer = capsuleHost.getAttribute('data-dock') === 'composer';

    if (panels.multiOpen) {
      if (panels.isMultiMorphing?.()) {
        panels.markMultiRelayout?.();
      } else {
        const mRect = multiBtn.getBoundingClientRect?.() || bRect;
        const anchorRect = mRect.width > 0 || mRect.height > 0 ? mRect : bRect;
        const availMultiW = multiBounds.availableWidth;
        const isEmptyMulti = Boolean(multiPanelEl.classList?.contains?.('is-empty'));
        const targetMultiW = Math.min(
          Math.round((isEmptyMulti ? MULTI_PANEL_EMPTY_WIDTH : MULTI_PANEL_WIDTH) * panelScale),
          availMultiW
        );
        multiPanelEl.style.maxWidth = `${availMultiW}px`;
        const measuredW =
          Number(multiPanelEl.offsetWidth) ||
          Number(multiPanelEl.getBoundingClientRect?.().width) ||
          0;
        const panelW = measuredW > 0 ? Math.min(measuredW, availMultiW) : targetMultiW;
        const panelH =
          Number(multiPanelEl.offsetHeight) ||
          Number(multiPanelEl.getBoundingClientRect?.().height) ||
          (isEmptyMulti ? 92 : 320);
        const spaceBelowMulti = vh - anchorRect.bottom - 12;
        const spaceAboveMulti = anchorRect.top - 16;
        const openMultiAbove =
          (isDockComposer && spaceAboveMulti > spaceBelowMulti) ||
          (anchorRect.bottom + 6 + panelH > vh - 8 && spaceAboveMulti > spaceBelowMulti);

        let top;
        let maxMultiH;
        if (openMultiAbove) {
          maxMultiH = Math.max(180, Math.floor(anchorRect.top - 20));
          multiPanelEl.style.maxHeight = `${maxMultiH}px`;
          const effMultiH = Math.min(Number(multiPanelEl.offsetHeight) || panelH, maxMultiH);
          top = Math.max(12, Math.round(anchorRect.top - effMultiH - 8));
        } else {
          top = Math.max(38, Math.round(anchorRect.bottom + 6));
          maxMultiH = Math.max(240, vh - top - 12);
          multiPanelEl.style.maxHeight = `${maxMultiH}px`;
        }
        patchClasses(multiPanelEl, { 'is-above': openMultiAbove });
        let left = Math.round(anchorRect.left);
        left = Math.min(left, multiBounds.maxRight - panelW);
        left = Math.max(multiBounds.minLeft, left);
        multiPanelEl.style.top = `${top}px`;
        multiPanelEl.style.left = `${left}px`;
        panels.syncMultiStableRect?.();
      }
    }

    const rightAnchorEdge =
      !topbarUpdateBtn.hasAttribute('hidden') && topbarUpdateBtn.getBoundingClientRect
        ? Math.max(bRect.right, topbarUpdateBtn.getBoundingClientRect().right || 0)
        : bRect.right;

    if (panels.popoverOpen) {
      const maxPopCardW = panelBounds.availableWidth;
      const popWidthMode = normalizeClientPopoverWidthMode(curSettings?.popoverWidthMode);
      let desiredPopW = Math.min(Math.round(POPOVER_BASE_WIDTH * panelScale), maxPopCardW);
      if (popWidthMode === 'custom') {
        desiredPopW = Math.min(
          normalizeClientPopoverWidth(curSettings?.popoverWidth),
          maxPopCardW
        );
      } else if (typeof popoverEl.querySelectorAll === 'function') {
        const panes = popoverEl.querySelectorAll('.table-viewport.is-step-table');
        const { scaleX: popScaleX } = getVisualTransformScale(popoverEl);
        const rawPopRectW = Number(popoverEl.getBoundingClientRect?.()?.width || 0);
        const curPopW = Number(
          popoverEl.offsetWidth ||
            (rawPopRectW > 0 ? rawPopRectW / popScaleX : 0) ||
            POPOVER_BASE_WIDTH
        );
        for (const pane of panes) {
          let anc = pane;
          let inHiddenTree = false;
          while (anc && anc !== popoverEl) {
            if (anc.hasAttribute?.('hidden')) {
              inHiddenTree = true;
              break;
            }
            anc = anc.parentElement || anc.parentNode;
          }
          if (inHiddenTree) continue;
          const tableEl = pane.querySelector?.('.steps-data-table') || pane.firstElementChild;
          if (!tableEl) continue;
          const paneContentW = getElementContentWidth(pane);
          let naturalTableW = 0;
          if (tableEl.style) {
            const wasLocked = Boolean(tableEl.classList?.contains?.('is-cols-locked'));
            const prevW = tableEl.style.width || '';
            const prevMinW = tableEl.style.minWidth || '';
            const theadEl = wasLocked ? tableEl.querySelector?.('thead') : null;
            const lockedThs = theadEl?.querySelectorAll
              ? Array.from(theadEl.querySelectorAll('th'))
              : [];
            const prevThWidths = lockedThs.map((th) => th?.style?.width || '');
            try {
              if (wasLocked) {
                tableEl.classList.remove('is-cols-locked');
                for (let i = 0; i < lockedThs.length; i++) {
                  if (lockedThs[i]?.style) lockedThs[i].style.width = '';
                }
              }
              tableEl.style.minWidth = '';
              tableEl.style.width = 'max-content';
              const { scaleX: tableScaleX } = getVisualTransformScale(tableEl, popoverEl);
              const rawTableRectW = Number(tableEl.getBoundingClientRect?.()?.width || 0);
              const unscaledRectW = rawTableRectW > 0 ? rawTableRectW / tableScaleX : 0;
              const layoutTableW = Math.max(
                Number(tableEl.scrollWidth || 0),
                Number(tableEl.offsetWidth || 0)
              );
              naturalTableW = Math.ceil(Math.max(unscaledRectW, layoutTableW));
            } finally {
              tableEl.style.width = prevW;
              tableEl.style.minWidth = prevMinW;
              if (wasLocked) {
                for (let i = 0; i < lockedThs.length; i++) {
                  if (lockedThs[i]?.style) lockedThs[i].style.width = prevThWidths[i];
                }
                tableEl.classList.add('is-cols-locked');
              }
            }
          } else {
            naturalTableW = Math.ceil(Number(tableEl.scrollWidth || tableEl.offsetWidth || 0));
          }
          if (naturalTableW > 0) {
            const chromeW =
              paneContentW > 0 && curPopW >= paneContentW
                ? Math.max(24, curPopW - paneContentW)
                : 52;
            desiredPopW = Math.max(
              desiredPopW,
              Math.min(POPOVER_MAX_AUTO_WIDTH, maxPopCardW, naturalTableW + chromeW + 4)
            );
          }
        }
      }
      const prevPopWidthStyle = popoverEl.style.width || '';
      const nextPopWidthStyle = `${desiredPopW}px`;
      popoverEl.style.setProperty?.('--wm-popover-w', nextPopWidthStyle);
      popoverEl.style.width = nextPopWidthStyle;

      const rawW =
        Number(popoverEl.offsetWidth) ||
        desiredPopW;
      const panelW = Math.min(rawW, maxPopCardW);
      const spaceBelowPop = vh - bRect.bottom - 12;
      const spaceAbovePop = bRect.top - 16;
      const openPopAbove =
        (isDockComposer && spaceAbovePop > spaceBelowPop) ||
        (spaceBelowPop < 360 && spaceAbovePop > spaceBelowPop);

      let top;
      if (openPopAbove) {
        const maxPopH = Math.max(240, Math.floor(bRect.top - 20));
        const targetPopH = Math.min(608, maxPopH);
        popoverEl.style.height = `${targetPopH}px`;
        popoverEl.style.maxHeight = `${maxPopH}px`;
        const actualPopH = Math.min(Number(popoverEl.offsetHeight) || targetPopH, maxPopH);
        top = Math.max(12, Math.round(bRect.top - actualPopH - 8));
      } else {
        popoverEl.style.height = '';
        top = Math.max(38, Math.min(vh - 140, Math.round(bRect.bottom + 6)));
        popoverEl.style.maxHeight = `${Math.max(240, vh - top - 12)}px`;
      }
      patchClasses(popoverEl, { 'is-above': openPopAbove });
      let left = Math.round(rightAnchorEdge - panelW);
      left = Math.min(left, panelBounds.maxRight - panelW);
      left = Math.max(panelBounds.minLeft, left);
      popoverEl.style.top = `${top}px`;
      popoverEl.style.left = `${left}px`;
      if (prevPopWidthStyle && prevPopWidthStyle !== nextPopWidthStyle) {
        refreshActiveViewScrollbars();
      }
    }

    if (panels.tooltipOpen && !panels.popoverOpen && !panels.multiOpen) {
      if (panels.isHoverMorphing?.()) {
        panels.markHoverRelayout?.();
      } else {
        hoverTipEl.style.maxWidth = `${panelBounds.availableWidth}px`;
        const rawW =
          Number(hoverTipEl.offsetWidth) ||
          Number(hoverTipEl.getBoundingClientRect?.().width) ||
          defaultCardW;
        const tipW = Math.min(rawW, panelBounds.availableWidth);
        const tipH =
          Number(hoverTipEl.offsetHeight) ||
          Number(hoverTipEl.getBoundingClientRect?.().height) ||
          480;
        const spaceBelowTip = vh - bRect.bottom - 12;
        const spaceAboveTip = bRect.top - 16;
        const openTipAbove =
          (isDockComposer && spaceAboveTip > spaceBelowTip) ||
          (bRect.bottom + 6 + tipH > vh - 8 && spaceAboveTip > spaceBelowTip);

        let top;
        if (openTipAbove) {
          const maxTipH = Math.max(220, Math.floor(bRect.top - 20));
          hoverTipEl.style.maxHeight = `${maxTipH}px`;
          const effTipH = Math.min(Number(hoverTipEl.offsetHeight) || tipH, maxTipH);
          top = Math.max(12, Math.round(bRect.top - effTipH - 8));
        } else {
          top = Math.max(38, Math.round(bRect.bottom + 6));
          hoverTipEl.style.maxHeight = `${Math.max(240, vh - top - 12)}px`;
        }
        patchClasses(hoverTipEl, { 'is-above': openTipAbove });
        let left = Math.round(rightAnchorEdge - tipW);
        if (panels.isSingleSlotHover?.()) {
          const slotEl = panels.getHoverAnchorEl?.();
          const sRect = slotEl?.getBoundingClientRect?.();
          if (sRect && sRect.width > 0) {
            left = Math.round(sRect.left + sRect.width / 2 - tipW / 2);
          }
        }
        left = Math.min(left, panelBounds.maxRight - tipW);
        left = Math.max(panelBounds.minLeft, left);
        hoverTipEl.style.top = `${top}px`;
        hoverTipEl.style.left = `${left}px`;
        panels.syncHoverStableRect?.();
      }
    }
  }

  function updateResponsiveLayout(dockOverride = undefined) {
    if (isDisposed()) return;
    syncHostLayoutObservers();
    const dockTarget = dockOverride === undefined ? resolveRuntimeDockTarget() : dockOverride;
    const avail = measureAvailableTitlebarWidth(dockTarget);
    const curTel = getTelemetry();
    const showMulti = resolveEffectiveShowMulti(curTel);
    const curUpdateMode = normalizeClientUpdateMode(
      curTel?.settings?.pluginUpdateMode,
      curTel?.settings?.autoUpdatePlugin
    );
    const hasUpdate = Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
    const slotCount = normalizeClientTopbarSlots(curTel?.settings?.topbarCapsuleSlots).length;
    const nextMode = computeCapsuleLayoutMode(avail, layoutMode, {
      showMulti,
      hasUpdate,
      slotCount,
    });
    if (nextMode !== layoutMode) {
      layoutMode = nextMode;
      capsuleHost.setAttribute('data-layout', layoutMode);
    }
    if (capsuleHost.getAttribute('data-dock') === 'fixed') {
      updateFixedFallbackPosition();
    }
    if (panels.popoverOpen || panels.tooltipOpen || panels.multiOpen) {
      positionFloatingElements();
    }
  }

  let resizeObserver = null;
  let layoutAttributeObserver = null;
  let observedResizeElements = new Set();
  let observedAttrElements = new Set();

  function setsEqual(nextSet, prevSet) {
    if (nextSet.size !== prevSet.size) return false;
    for (const item of nextSet) {
      if (!prevSet.has(item)) return false;
    }
    return true;
  }

  function collectPaneAncestorWrappers(seedElements, targetSet) {
    const bodyEl = document.body;
    const rootEl = document.documentElement;
    for (const seed of seedElements) {
      if (!seed) continue;
      targetSet.add(seed);
      let parent = seed.parentElement;
      let depth = 0;
      while (parent && parent !== bodyEl && parent !== rootEl && depth < 8) {
        targetSet.add(parent);
        parent = parent.parentElement;
        depth += 1;
      }
    }
  }

  function syncHostLayoutObservers() {
    if (!resizeObserver && !layoutAttributeObserver) return false;
    const navEl = document.querySelector?.('div[role="navigation"]') || null;
    const rightSidebarEls = getRightSidebarLayoutElements();

    const nextResize = new Set();
    if (document.body) nextResize.add(document.body);
    if (observedTitlebar) nextResize.add(observedTitlebar);
    collectPaneAncestorWrappers([navEl, ...rightSidebarEls], nextResize);

    const nextAttr = new Set();
    collectPaneAncestorWrappers([navEl, ...rightSidebarEls], nextAttr);

    let changed = false;
    if (resizeObserver && !setsEqual(nextResize, observedResizeElements)) {
      resizeObserver.disconnect();
      observedResizeElements = nextResize;
      for (const el of nextResize) {
        resizeObserver.observe(el);
      }
      changed = true;
    }
    if (layoutAttributeObserver && !setsEqual(nextAttr, observedAttrElements)) {
      layoutAttributeObserver.disconnect();
      observedAttrElements = nextAttr;
      for (const el of nextAttr) {
        layoutAttributeObserver.observe(el, {
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'],
        });
      }
      changed = true;
    }
    return changed;
  }

  function scheduleLayoutSync() {
    if (isDisposed()) return;
    if (typeof requestAnimationFrame === 'function') {
      if (layoutRafId) return;
      layoutRafId = requestAnimationFrame(() => {
        layoutRafId = 0;
        updateResponsiveLayout();
      });
    } else {
      updateResponsiveLayout();
    }
  }

  function syncHostLayout() {
    if (isDisposed()) return;
    const observersChanged = syncHostLayoutObservers();
    if (!(panels.popoverOpen || panels.tooltipOpen || panels.multiOpen)) {
      lastHostBoundsSig = '';
      return;
    }
    const nextSig = readHostBoundsSnapshot().sig;
    if (!observersChanged && nextSig === lastHostBoundsSig) {
      return;
    }
    lastHostBoundsSig = nextSig;
    positionFloatingElements();
  }

  function ensureCapsuleDocked() {
    if (isDisposed()) return false;
    const bodyOrDoc = document.body || document.documentElement;
    if (bodyOrDoc && !portalHost.isConnected) {
      bodyOrDoc.appendChild(portalHost);
    }
    syncCapsuleOsAttr();
    ensureWorkbenchThemeObserved();

    const dockTarget = resolveRuntimeDockTarget();
    if (dockTarget) {
      if (capsuleHost.style.display === 'none') {
        capsuleHost.style.display = '';
      }
      const { kind, titlebar, targetContainer, actionToolbar } = dockTarget;
      if (kind === 'composer') {
        if (patchedActionToolbar !== actionToolbar) {
          restorePatchedActionToolbar();
          if (actionToolbar?.style) {
            patchedActionToolbar = actionToolbar;
            patchedActionToolbarPrevMargin = actionToolbar.style.marginLeft || '';
            actionToolbar.style.marginLeft = '0px';
          }
        }
        if (dockTarget.anchorNode) {
          if (
            (capsuleHost.parentElement || capsuleHost.parentNode) !== targetContainer ||
            !isImmediatelyBeforeNode(capsuleHost, dockTarget.anchorNode)
          ) {
            targetContainer.insertBefore(capsuleHost, dockTarget.anchorNode);
          }
        } else {
          const lastEl =
            targetContainer.lastElementChild !== undefined
              ? targetContainer.lastElementChild
              : targetContainer.children?.[targetContainer.children.length - 1] ||
                targetContainer.lastChild;
          if (
            (capsuleHost.parentElement || capsuleHost.parentNode) !== targetContainer ||
            lastEl !== capsuleHost
          ) {
            targetContainer.appendChild(capsuleHost);
          }
        }
        patchAttr(capsuleHost, 'data-dock', 'composer');
        patchAttr(
          capsuleHost,
          'data-composer-push',
          dockTarget.needsAutoMarginTransfer ? '1' : null
        );
      } else if (kind === 'ide-titlebar') {
        if (patchedActionToolbar !== actionToolbar) {
          restorePatchedActionToolbar();
          if (actionToolbar?.style) {
            patchedActionToolbar = actionToolbar;
            patchedActionToolbarPrevMargin = actionToolbar.style.marginLeft || '';
            actionToolbar.style.marginLeft = '0px';
          }
        }
        if (capsuleHost.parentElement !== targetContainer || targetContainer.firstChild !== capsuleHost) {
          if (targetContainer.firstChild) {
            targetContainer.insertBefore(capsuleHost, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(capsuleHost);
          }
        }
        patchAttr(capsuleHost, 'data-dock', 'ide-titlebar');
        patchAttr(capsuleHost, 'data-composer-push', null);
      } else {
        restorePatchedActionToolbar();
        if (capsuleHost.parentElement !== targetContainer) {
          if (targetContainer.firstChild && targetContainer !== titlebar) {
            targetContainer.insertBefore(capsuleHost, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(capsuleHost);
          }
        }
        patchAttr(capsuleHost, 'data-dock', 'flow');
        patchAttr(capsuleHost, 'data-composer-push', null);
      }
      if (capsuleHost.style.top) capsuleHost.style.top = '';
      if (capsuleHost.style.right) capsuleHost.style.right = '';

      if (observedTitlebar !== titlebar) {
        observedTitlebar = titlebar;
      }
    } else if (isIdeExtensionChatFrame()) {
      restorePatchedActionToolbar();
      if (panels.popoverOpen) setPopoverOpen(false);
      if (panels.multiOpen) setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      if (panels.tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      if (bodyOrDoc && (capsuleHost.parentElement || capsuleHost.parentNode) !== bodyOrDoc) {
        bodyOrDoc.appendChild(capsuleHost);
      }
      capsuleHost.style.display = 'none';
      patchAttr(capsuleHost, 'data-dock', 'pending-composer');
      patchAttr(capsuleHost, 'data-composer-push', null);
    } else if (bodyOrDoc) {
      if (capsuleHost.style.display === 'none') {
        capsuleHost.style.display = '';
      }
      restorePatchedActionToolbar();
      if (capsuleHost.parentElement !== bodyOrDoc) {
        bodyOrDoc.appendChild(capsuleHost);
      }
      patchAttr(capsuleHost, 'data-dock', 'fixed');
      patchAttr(capsuleHost, 'data-composer-push', null);
      updateFixedFallbackPosition();
    }

    updateResponsiveLayout(dockTarget);
    return Boolean(capsuleHost.isConnected && portalHost.isConnected);
  }

  function scheduleDockSync() {
    if (isDisposed()) return;
    if (typeof requestAnimationFrame === 'function') {
      if (dockRafId) return;
      dockRafId = requestAnimationFrame(() => {
        dockRafId = 0;
        ensureCapsuleDocked();
      });
    } else {
      ensureCapsuleDocked();
    }
  }


  function start() {
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleLayoutSync());
    }
    if (typeof MutationObserver !== 'undefined') {
      layoutAttributeObserver = new MutationObserver(() => scheduleLayoutSync());
    }
    syncHostLayoutObservers();
  }
  function stopScheduling() {
    if (dockRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(dockRafId);
    dockRafId = 0;
    if (layoutRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(layoutRafId);
    layoutRafId = 0;
  }
  const scope = createDisposableScope('OverlayPlacement');
  scope.add(stopScheduling);
  scope.add(() => {
    resizeObserver?.disconnect();
    observedResizeElements.clear();
  });
  scope.add(() => {
    layoutAttributeObserver?.disconnect();
    observedAttrElements.clear();
    lastHostBoundsSig = '';
  });
  scope.add(restorePatchedActionToolbar);
  return { positionFloatingElements, updateResponsiveLayout, syncHostLayout, ensureCapsuleDocked, scheduleDockSync, resolveRuntimeDockTarget, isDockPlacementSynced, syncCapsuleOsAttr, start, stopScheduling, dispose: scope.dispose, getLayoutMode: () => layoutMode };
}
