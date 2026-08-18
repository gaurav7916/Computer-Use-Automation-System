/**
 * Desktop surface — deliberately a stub, deliberately typed.
 *
 * This file exists to prove one claim in REPORT.md: that nothing above the
 * Surface interface needs to change to add a native app. The recorder, the
 * locator ladder, the checkpoint evaluator, the replay engine, the policy guard
 * and the escalation model all consume `Surface`, `UISnapshot` and
 * `TargetDescriptor` — none of which mention the DOM.
 *
 * What a real implementation would swap in, and nothing else:
 *
 *   snapshot()   Windows: UIAutomation tree walk. ControlType -> UIRole,
 *                Name property -> accessible name, RuntimeId -> ephemeral ref,
 *                BoundingRectangle -> bounds, ancestor Pane/Window Name -> scope.
 *                macOS: AXUIElement with AXRole/AXTitle/AXValue.
 *                Terminal/Citrix/thin client: OCR over a screenshot with a
 *                text-region grouping pass; role becomes a guess, so the ladder
 *                leans harder on anchors and ordinals and confidence drops.
 *
 *   act()        SendInput / CGEvent at screen coordinates. This is already what
 *                the web driver's default path does, which is why 'human' mode is
 *                the default there rather than element.click().
 *
 *   screenshot() Window capture rather than page capture.
 *
 * The one genuinely new problem is *entry*: a URL is a portable address and a
 * running application is not, so Capability.target.entryUrlPattern becomes an
 * entry descriptor union (url | launch command + window title matcher). That is
 * a schema addition, not a schema change — noted in REPORT.md §4.
 */

import type {
  ActResult, LeaseToken, Surface, SurfaceAction, UISnapshot,
} from '../core/types.ts';

export class DesktopSurfaceNotImplemented extends Error {
  constructor(what: string) {
    super(
      `Desktop surface is a documented stub: ${what}. ` +
        `See src/surface/desktop.stub.ts and REPORT.md §4 for the intended implementation.`,
    );
    this.name = 'DesktopSurfaceNotImplemented';
  }
}

export class DesktopSurface implements Surface {
  readonly kind = 'desktop' as const;

  private readonly appId: string;

  constructor(appId: string) {
    this.appId = appId;
  }

  snapshot(): Promise<UISnapshot> {
    throw new DesktopSurfaceNotImplemented(`snapshot() for app "${this.appId}"`);
  }

  act(_action: SurfaceAction, _lease: LeaseToken): Promise<ActResult> {
    throw new DesktopSurfaceNotImplemented('act()');
  }

  screenshot(): Promise<Uint8Array> {
    throw new DesktopSurfaceNotImplemented('screenshot()');
  }

  location(): Promise<{ url: string; title: string }> {
    throw new DesktopSurfaceNotImplemented('location()');
  }

  async close(): Promise<void> {
    /* nothing to close */
  }
}
