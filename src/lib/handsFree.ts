/**
 * Hands-free conversation keeps the microphone open while Voice speaks, so
 * the reader can cut in by voice. That only works where the browser's echo
 * cancellation removes the page's own speech from the microphone, which
 * differs by device and has to be tested on the device: on iOS, opening the
 * microphone can also move speech to the earpiece. The switch is offered
 * only on device classes the owner's device test has passed.
 */

export type DeviceClass = "desktop" | "android" | "ios" | "unknown";

/**
 * The device classes whose device test passed. None yet: add a class here
 * once the owner has passed it (see the README's "Hands-free").
 */
export const HANDS_FREE_PASSED_DEVICE_CLASSES: readonly DeviceClass[] = [];

/** What kind of device a browser runs on; an iPad that reports itself as a Mac counts as iOS. */
export function deviceClass(device: { readonly userAgent: string; readonly maxTouchPoints: number }): DeviceClass {
  const agent = device.userAgent;
  if (/iPhone|iPad|iPod/u.test(agent)) return "ios";
  if (/Macintosh/u.test(agent) && device.maxTouchPoints > 1) return "ios";
  if (/Android/u.test(agent)) return "android";
  if (/Windows|Macintosh|X11|Linux|CrOS/u.test(agent)) return "desktop";
  return "unknown";
}

export function handsFreeOffered(device: DeviceClass): boolean {
  return HANDS_FREE_PASSED_DEVICE_CLASSES.includes(device);
}
