/**
 * `@e2e-dev/core`: drive a browser or a device from plain code. No test
 * runner, config file, report, or `expect`. `context.agent` loads the AI SDK
 * on its first call, so a program that never calls it never loads it. The
 * test runner, `e2e`, is built on it.
 */

export { launch, type AgentsConfig, type CoreAppOf, type CoreContext, type CoreContextMembers, type CreateContextOptions, type LaunchApp, type LaunchOptions } from './launch.ts';
export { secrets } from '../secrets.ts';
export type { Secrets } from '../types.ts';
export { ConfigurationError, isE2EError, type ErrorCategory, type ErrorDetails } from '../internal/errors.ts';
export type { EngineHandle } from '../engine/index.ts';
export type { EngineAliasesOf, EngineAppOf, EngineContextBaseOf, EngineContextOf, EngineScreenOf } from '../types/fixtures.ts';
export type { SessionEvent } from '../engine/session.ts';
export type {
  ActionOptions,
  ActOptions,
  Agent,
  App,
  AppOpenOptions,
  AppScreenshotOptions,
  CacheConfig,
  CacheMode,
  AppPermissionState,
  ClickOptions,
  Context,
  ContextOptions,
  ContextStorage,
  DeprecatedAppMembers,
  Expectable,
  FilePayload,
  JsonPrimitive,
  JsonValue,
  KeyModifier,
  LaunchArgumentValue,
  LaunchArguments,
  Keyboard,
  Locator,
  LongPressOptions,
  NavigateOptions,
  Point,
  PressSequentiallyOptions,
  RecordedVideo,
  RecordedVideoFile,
  RecordedVideoLink,
  RecordingOptions,
  Role,
  RoleAlias,
  RoleOptions,
  ScrollDirection,
  ScrollEdge,
  Screen,
  ScreenCoordinate,
  ScreenMatcher,
  ScreenPoint,
  ScreenScope,
  ScreenshotClip,
  Secret,
  SelectOption,
  SwipeOptions,
  SwipePathOptions,
  TapOptions,
  TestApp,
  TextMatch,
  TextMatchOptions,
  WebResponse,
  WindowContext,
  WindowScreen,
} from '../types.ts';
