/**
 * @fileoverview Overlay host typography, theme mirroring and appearance observers.
 */

import { applyAppearanceToRoot, normalizeClientFontScale, resolveSettingsModernUi } from '../../../core/appearance.js';


export function createOverlayTheme({ capsuleHost, portalHost, panelElements, isDisposed, getSettings }) {
  function syncPortalAppearance(settings) {
    applyAppearanceToRoot(capsuleHost, settings, { includeFontScale: false });
    applyAppearanceToRoot(portalHost, settings, { includeFontScale: true });
    const scaleKey = normalizeClientFontScale(settings?.fontScale);
    const isModernUi = resolveSettingsModernUi(settings);
    const colorScheme = portalHost.getAttribute?.('data-color-scheme') || 'light';
    for (const el of panelElements) {
      if (el.getAttribute?.('data-font-scale') !== scaleKey) {
        el.setAttribute?.('data-font-scale', scaleKey);
      }
      if (el.getAttribute?.('data-color-scheme') !== colorScheme) {
        el.setAttribute?.('data-color-scheme', colorScheme);
      }
      if (isModernUi) {
        if (el.getAttribute?.('data-modern-ui') !== 'true') {
          el.setAttribute?.('data-modern-ui', 'true');
        }
      } else if (el.hasAttribute?.('data-modern-ui')) {
        el.removeAttribute?.('data-modern-ui');
      }
    }
  }

  let observedWorkbench = null;
  let themeObserver = null;
  const mirroredThemeVars = new Map();
  const mirroredTypographyVars = new Map();

  function isUsableHostFontStack(raw) {
    const val = String(raw || '').trim();
    if (!val) return false;
    const bare = val.replace(/["']/g, '').trim();
    return !/^(?:initial|inherit|unset|revert|serif|sans-serif|monospace|times new roman|arial)$/i.test(
      bare
    );
  }

  function syncHostTypographyVars(rootCs, bodyCs, wbCs) {
    const readProp = (cs, prop, fallbackKey = '') => {
      if (!cs) return '';
      const v = String(cs.getPropertyValue?.(prop) || (fallbackKey ? cs[fallbackKey] : '') || '').trim();
      return isUsableHostFontStack(v) ? v : '';
    };
    const hostFontSans =
      readProp(rootCs, '--font-sans') ||
      readProp(bodyCs, '--font-sans') ||
      readProp(rootCs, '--font-family') ||
      readProp(bodyCs, '--font-family') ||
      readProp(wbCs, '--vscode-font-family') ||
      readProp(bodyCs, 'font-family', 'fontFamily') ||
      readProp(rootCs, 'font-family', 'fontFamily');
    const hostFontMono =
      readProp(rootCs, '--font-mono') ||
      readProp(bodyCs, '--font-mono') ||
      readProp(rootCs, '--editor-font-family') ||
      readProp(bodyCs, '--editor-font-family') ||
      readProp(wbCs, '--vscode-editor-font-family') ||
      readProp(rootCs, '--font-code');

    for (const [cssVar, hostVar, val] of [
      ['--font-sans', '--host-font-sans', hostFontSans],
      ['--font-mono', '--host-font-mono', hostFontMono],
    ]) {
      const prevVal = mirroredTypographyVars.get(cssVar) || '';
      if (val) {
        if (prevVal !== val) {
          portalHost.style.setProperty?.(cssVar, val);
          portalHost.style.setProperty?.(hostVar, val);
          mirroredTypographyVars.set(cssVar, val);
        }
      } else if (prevVal) {
        if (typeof portalHost.style.removeProperty === 'function') {
          portalHost.style.removeProperty(cssVar);
          portalHost.style.removeProperty(hostVar);
        } else {
          portalHost.style.setProperty?.(cssVar, '');
          portalHost.style.setProperty?.(hostVar, '');
        }
        mirroredTypographyVars.delete(cssVar);
      }
    }
  }

  function syncWorkbenchThemeVars() {
    if (isDisposed()) return null;
    if (
      typeof document === 'undefined' ||
      typeof document.querySelector !== 'function' ||
      typeof window.getComputedStyle !== 'function'
    ) {
      return null;
    }
    const workbenchEl = document.querySelector('.monaco-workbench');
    const rootCs = document.documentElement
      ? window.getComputedStyle(document.documentElement)
      : null;
    const bodyCs = document.body ? window.getComputedStyle(document.body) : null;
    const wbOnlyCs = workbenchEl ? window.getComputedStyle(workbenchEl) : null;
    syncHostTypographyVars(rootCs, bodyCs, wbOnlyCs);
    const nativeRootBg = String(
      rootCs?.getPropertyValue?.('--background') ||
        bodyCs?.getPropertyValue?.('--background') ||
        ''
    ).trim();
    if (nativeRootBg) {
      if (mirroredThemeVars.size > 0) {
        for (const k of mirroredThemeVars.keys()) {
          portalHost.style.removeProperty?.(k);
          capsuleHost.style.removeProperty?.(k);
        }
        mirroredThemeVars.clear();
      }
      return workbenchEl || document.documentElement || null;
    }

    const themeSourceEl = workbenchEl || document.documentElement || document.body;
    if (!themeSourceEl) return null;
    const wbCs = window.getComputedStyle(themeSourceEl);
    const pick = (...names) => {
      for (const name of names) {
        const val = String(wbCs?.getPropertyValue?.(name) || '').trim();
        if (val) return val;
      }
      return '';
    };

    const bgVal = pick(
      '--vscode-sideBar-background',
      '--vscode-editor-background',
      '--vscode-panel-background'
    );
    const widgetCardVal = pick('--vscode-editorWidget-background');
    const cardVal = widgetCardVal && widgetCardVal !== bgVal ? widgetCardVal : '';
    const borderVal = pick(
      '--vscode-widget-border',
      '--vscode-panel-border',
      '--vscode-commandCenter-border',
      '--vscode-contrastBorder'
    );
    const nextVars = [
      ['--background', bgVal],
      ['--card', cardVal],
      ['--foreground', pick('--vscode-foreground', '--vscode-editor-foreground')],
      [
        '--muted-foreground',
        pick('--vscode-descriptionForeground', '--vscode-sideBarTitle-foreground'),
      ],
      ['--secondary', pick('--vscode-toolbar-hoverBackground', '--vscode-list-hoverBackground')],
      ['--border', borderVal],
      [
        '--card-border',
        pick('--vscode-widget-border', '--vscode-panel-border', '--vscode-contrastBorder'),
      ],
      [
        '--primary',
        pick('--vscode-textLink-foreground', '--vscode-button-background', '--vscode-focusBorder'),
      ],
      ['--primary-foreground', pick('--vscode-button-foreground')],
      ['--ring', pick('--vscode-focusBorder')],
      ['--destructive', pick('--vscode-errorForeground', '--vscode-editorError-foreground')],
    ];

    for (const [cssVar, val] of nextVars) {
      const prevVal = mirroredThemeVars.get(cssVar) || '';
      if (val) {
        if (prevVal !== val) {
          portalHost.style.setProperty?.(cssVar, val);
          capsuleHost.style.setProperty?.(cssVar, val);
          mirroredThemeVars.set(cssVar, val);
        }
      } else if (prevVal) {
        if (typeof portalHost.style.removeProperty === 'function') {
          portalHost.style.removeProperty(cssVar);
        } else {
          portalHost.style.setProperty?.(cssVar, '');
        }
        if (typeof capsuleHost.style.removeProperty === 'function') {
          capsuleHost.style.removeProperty(cssVar);
        } else {
          capsuleHost.style.setProperty?.(cssVar, '');
        }
        mirroredThemeVars.delete(cssVar);
      }
    }
    return themeSourceEl;
  }

  function ensureWorkbenchThemeObserved() {
    const wb = syncWorkbenchThemeVars();
    syncPortalAppearance(getSettings());
    if (wb && wb !== observedWorkbench && themeObserver) {
      observedWorkbench = wb;
      themeObserver.observe(wb, { attributes: true, attributeFilter: ['class', 'style'] });
    }
  }


  function start() {
    if (typeof MutationObserver === 'undefined') return;
    themeObserver = new MutationObserver(() => {
      syncWorkbenchThemeVars();
      syncPortalAppearance(getSettings());
    });
    if (document.head) {
      themeObserver.observe(document.head, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    if (document.documentElement) {
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
      });
    }
    if (document.body) {
      themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
      });
    }
  }
  function dispose() { themeObserver?.disconnect(); themeObserver = null; }
  return { start, dispose, syncPortalAppearance, syncWorkbenchThemeVars, ensureWorkbenchThemeObserved, hasObservedWorkbench: () => Boolean(observedWorkbench) };
}
