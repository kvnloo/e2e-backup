/**
 * `@e2e-dev/mobile-experimental/webdriver`: opens and ends the W3C WebDriver session of a
 * device provider whose devices sit behind an Appium server. Its transport
 * goes on the lease, and the engine drives the device through it.
 */

export { createWebDriverSession, deleteWebDriverSession } from './webdriver/client.ts';
export type { WebDriverSession, WebDriverSessionRequest } from './webdriver/client.ts';
export type { JsonObject, JsonValue, WebDriverTransport } from './bindings.ts';
export type { MobilePlatform } from './options.ts';
