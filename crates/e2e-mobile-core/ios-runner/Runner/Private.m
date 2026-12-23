#import "Private.h"

const NSInteger E2EFailureDelivered = 2;
const NSInteger E2EFailureMissing = 3;

@interface XCPointerEventPath : NSObject
- (instancetype)initForTouchAtPoint:(CGPoint)point offset:(double)offset;
- (instancetype)initForTextInput;
- (void)moveToPoint:(CGPoint)point atOffset:(double)offset;
- (void)liftUpAtOffset:(double)offset;
- (void)typeText:(NSString *)text atOffset:(double)offset typingSpeed:(NSUInteger)speed shouldRedact:(BOOL)redact;
- (void)typeKey:(NSString *)key modifiers:(NSUInteger)modifiers atOffset:(double)offset;
@end

@interface XCSynthesizedEventRecord : NSObject
- (instancetype)initWithName:(NSString *)name;
- (instancetype)initWithName:(NSString *)name interfaceOrientation:(NSInteger)orientation;
- (void)addPointerEventPath:(XCPointerEventPath *)path;
- (double)maximumOffset;
@end

@interface NSObject (E2E)
+ (id)elementWithProcessIdentifier:(pid_t)pid;
+ (id)axAttributesForElementSnapshotKeyPaths:(NSArray *)keyPaths isMacOS:(BOOL)mac;
- (id)accessibilityInterface;
- (id)eventSynthesizer;
- (id)synthesizeEvent:(id)record completion:(void (^)(BOOL sent, NSError *_Nullable error))completion;
- (void)notifyOnNextOccurrenceOfUserTestingEvent:(NSString *)event handler:(dispatch_block_t)handler;
- (NSDictionary *)defaultParameters;
- (id)requestSnapshotForElement:(id)element attributes:(NSArray *)attributes parameters:(NSDictionary *)parameters error:(NSError **)error;
- (NSArray *)activeForegroundApplications;
- (BOOL)hasKeyboardFocus;
- (uint64_t)traits;
- (NSObject *)currentProcess;
- (void)_notifyWhenMainRunLoopIsIdle:(void (^)(NSError *_Nullable))reply;
- (void)_notifyWhenAnimationsAreIdle:(void (^)(NSError *_Nullable))reply;
- (instancetype)initWithUniformTypeIdentifier:(NSString *)type compressionQuality:(double)quality;
- (id)screenshotWithEncoding:(id)encoding options:(NSUInteger)options;
- (id)internalImage;
- (NSData *)data;
@end

static NSError *Failed(NSInteger code, NSString *message) {
  return [NSError errorWithDomain:@"e2e" code:code userInfo:@{NSLocalizedDescriptionKey: message}];
}

static BOOL Has(Class class, NSArray<NSString *> *selectors) {
  for (NSString *name in selectors) {
    SEL selector = NSSelectorFromString(name);
    if (![class instancesRespondToSelector:selector] && ![class respondsToSelector:selector]) return NO;
  }
  return class != nil;
}

@implementation E2EPrivate

+ (NSSet<NSString *> *)capabilities {
  Class path = NSClassFromString(@"XCPointerEventPath"), record = NSClassFromString(@"XCSynthesizedEventRecord"), node = NSClassFromString(@"XCElementSnapshot");
  id client = Has(XCUIDevice.class, @[@"accessibilityInterface"]) ? [XCUIDevice.sharedDevice accessibilityInterface] : nil;
  id synthesizer = Has(XCUIDevice.class, @[@"eventSynthesizer"]) ? [XCUIDevice.sharedDevice eventSynthesizer] : nil;
  BOOL events = Has(record, @[@"initWithName:", @"initWithName:interfaceOrientation:", @"addPointerEventPath:", @"maximumOffset"]) && [synthesizer respondsToSelector:@selector(synthesizeEvent:completion:)];
  NSMutableSet *found = [NSMutableSet set];
  if (events && Has(path, @[@"initForTouchAtPoint:offset:", @"moveToPoint:atOffset:", @"liftUpAtOffset:"]) && Has(XCUIApplication.class, @[@"interfaceOrientation"])) [found addObject:@"touch"];
  if (events && Has(path, @[@"initForTextInput", @"typeText:atOffset:typingSpeed:shouldRedact:", @"typeKey:modifiers:atOffset:"])) [found addObject:@"text"];
  if ([client respondsToSelector:@selector(requestSnapshotForElement:attributes:parameters:error:)] && [client respondsToSelector:@selector(defaultParameters)]
      && Has(node, @[@"axAttributesForElementSnapshotKeyPaths:isMacOS:"]) && Has(NSClassFromString(@"XCAccessibilityElement"), @[@"elementWithProcessIdentifier:"])
      && Has(XCUIApplication.class, @[@"processID"])) [found addObject:@"snapshot"];
  if (Has(XCUIScreen.class, @[@"screenshotWithEncoding:options:"]) && Has(NSClassFromString(@"XCTImageEncoding"), @[@"initWithUniformTypeIdentifier:compressionQuality:"])
      && Has(XCUIScreenshot.class, @[@"internalImage"])) [found addObject:@"screenshot"];
  if ([client respondsToSelector:@selector(activeForegroundApplications)] && Has(XCUIApplication.class, @[@"bundleID", @"processID"])) [found addObject:@"foreground"];
  return found;
}

+ (BOOL)catching:(NS_NOESCAPE dispatch_block_t)block error:(NSError **)error {
  @try {
    block();
    return YES;
  } @catch (NSException *exception) {
    if (error) *error = Failed(E2EFailureDelivered, [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
    return NO;
  }
}

/// Runs a private call that sends nothing itself, so an exception means only that this Xcode changed it.
static BOOL Reach(NS_NOESCAPE dispatch_block_t block, NSError **error) {
  NSError *raised = nil;
  if ([E2EPrivate catching:block error:&raised]) return YES;
  if (error) *error = Failed(E2EFailureMissing, raised.localizedDescription);
  return NO;
}

static BOOL Await(double seconds, void (^ask)(void (^)(NSError *_Nullable))) {
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  ask(^(NSError *_) { dispatch_semaphore_signal(done); });
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
  while (dispatch_semaphore_wait(done, DISPATCH_TIME_NOW) != 0) {
    if (deadline.timeIntervalSinceNow <= 0) return NO;
    [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
  }
  return YES;
}

/// The event testmanagerd has not answered for yet, and how it ended. Only the main thread uses them, except for the end,
/// which the group orders.
static dispatch_group_t Outstanding;
static NSError *OutstandingFailure;

/// Waits out the previous event, since testmanagerd plays one at a time.
static BOOL Join(NSError **error) {
  if (!Outstanding) return YES;
  if (dispatch_group_wait(Outstanding, dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC)) != 0) {
    if (error) *error = Failed(1, @"the previous input never finished");
    return NO;
  }
  Outstanding = nil;
  NSError *failure = OutstandingFailure;
  OutstandingFailure = nil;
  if (failure && error) *error = Failed(1, [@"the previous input failed: " stringByAppendingString:failure.localizedDescription]);
  return failure == nil;
}

/// Sends an event. testmanagerd replies only once it has torn its virtual digitizer down, some 200 ms after the lift,
/// while the app itself reports `confirmation` a frame or two after it. With a confirmation this returns on whichever
/// comes first, and the reply is joined before the next event.
static BOOL Send(XCSynthesizedEventRecord *record, NSString *_Nullable confirmation, NSError **error) {
  id session = [XCUIDevice.sharedDevice eventSynthesizer];
  dispatch_group_t group = Outstanding = dispatch_group_create();
  dispatch_group_enter(group);
  BOOL answered = Await([record maximumOffset] + 10, ^(void (^reply)(NSError *)) {
    if (confirmation) [E2EPrivate catching:^{ [[XCUIDevice.sharedDevice accessibilityInterface] notifyOnNextOccurrenceOfUserTestingEvent:confirmation handler:^{ reply(nil); }]; } error:nil];
    [session synthesizeEvent:record completion:^(BOOL sent, NSError *failure) {
      if (!sent) OutstandingFailure = failure ?: Failed(1, @"testmanagerd gave no reason");
      dispatch_group_leave(group);
      reply(nil);
    }];
  });
  if (!answered) {
    if (error) *error = Failed(E2EFailureDelivered, @"the input was not confirmed in time");
    return NO;
  }
  if (dispatch_group_wait(group, DISPATCH_TIME_NOW) != 0) return YES;
  // Already answered, so a refusal belongs to this event.
  Outstanding = nil;
  NSError *failure = OutstandingFailure;
  OutstandingFailure = nil;
  if (failure && error) *error = Failed(E2EFailureDelivered, [@"the input failed: " stringByAppendingString:failure.localizedDescription]);
  return failure == nil;
}

+ (BOOL)touch:(const E2EStroke *)strokes count:(NSInteger)count confirm:(BOOL)confirm error:(NSError **)error {
  __block XCSynthesizedEventRecord *record = nil;
  if (!Reach(^{
    record = [[NSClassFromString(@"XCSynthesizedEventRecord") alloc] initWithName:@"e2e touch" interfaceOrientation:UIInterfaceOrientationPortrait];
    for (NSInteger i = 0; i < count; i++) {
      E2EStroke stroke = strokes[i];
      XCPointerEventPath *path = [[NSClassFromString(@"XCPointerEventPath") alloc] initForTouchAtPoint:stroke.from offset:stroke.start];
      if (stroke.move > 0) {
        if (stroke.hold > 0) [path moveToPoint:stroke.from atOffset:stroke.start + stroke.hold];
        // One point per frame: testmanagerd adds none, and an app may need several moves to see a gesture.
        NSInteger frames = MAX((NSInteger)(stroke.move * 60), 1);
        for (NSInteger frame = 1; frame <= frames; frame++) {
          double part = (double)frame / frames;
          CGPoint at = CGPointMake(stroke.from.x + (stroke.to.x - stroke.from.x) * part, stroke.from.y + (stroke.to.y - stroke.from.y) * part);
          [path moveToPoint:at atOffset:stroke.start + stroke.hold + stroke.move * part];
        }
      }
      [path liftUpAtOffset:stroke.start + stroke.lift];
      [record addPointerEventPath:path];
    }
  }, error)) return NO;
  return Join(error) && Send(record, confirm ? @"TouchEventsCompleted" : nil, error);
}

static BOOL SendText(void (NS_NOESCAPE ^write)(XCPointerEventPath *), NSError **error) {
  __block XCSynthesizedEventRecord *record = nil;
  if (!Reach(^{
    XCPointerEventPath *path = [[NSClassFromString(@"XCPointerEventPath") alloc] initForTextInput];
    write(path);
    record = [[NSClassFromString(@"XCSynthesizedEventRecord") alloc] initWithName:@"e2e text"];
    [record addPointerEventPath:path];
  }, error)) return NO;
  return Join(error) && Send(record, nil, error);
}

+ (BOOL)type:(NSString *)text rate:(NSUInteger)rate error:(NSError **)error {
  return SendText(^(XCPointerEventPath *path) { [path typeText:text atOffset:0 typingSpeed:rate shouldRedact:YES]; }, error);
}

+ (BOOL)pressKey:(NSString *)key error:(NSError **)error {
  return SendText(^(XCPointerEventPath *path) { [path typeKey:key modifiers:0 atOffset:0]; }, error);
}

+ (nullable id<XCUIElementSnapshot>)snapshot:(pid_t)pid maxDepth:(NSInteger)maxDepth maxChildren:(NSInteger)maxChildren error:(NSError **)error {
  // Never ask for `children`: XPC cannot decode that reply and drops it, and the call then hangs for a minute. The tree
  // comes without asking.
  static NSArray *attributes;
  __block id root = nil;
  __block NSError *failure = nil;
  if (!Reach(^{
    if (!attributes) {
      NSArray *keyPaths = @[@"elementType", @"identifier", @"label", @"value", @"placeholderValue", @"frame", @"enabled", @"selected", @"hasKeyboardFocus", @"traits"];
      id found = [NSClassFromString(@"XCElementSnapshot") axAttributesForElementSnapshotKeyPaths:keyPaths isMacOS:NO];
      attributes = [found isKindOfClass:NSSet.class] ? [found allObjects] : found;
    }
    id client = [XCUIDevice.sharedDevice accessibilityInterface];
    NSMutableDictionary *parameters = [NSMutableDictionary dictionaryWithDictionary:[client defaultParameters] ?: @{}];
    parameters[@"maxDepth"] = @(maxDepth);
    if (maxChildren > 0) parameters[@"maxChildren"] = @(maxChildren);
    NSError *inner = nil;
    id result = [client requestSnapshotForElement:[NSClassFromString(@"XCAccessibilityElement") elementWithProcessIdentifier:pid] attributes:attributes parameters:parameters error:&inner];
    failure = inner;
    root = [result valueForKey:@"_rootElementSnapshot"];
  }, error)) return nil;
  if (!root && error) *error = failure ?: Failed(1, @"the accessibility snapshot came back empty");
  return root;
}

+ (NSInteger)flagsOf:(id<XCUIElementSnapshot>)node {
  id object = node;
  NSInteger flags = 0;
  if ([object respondsToSelector:@selector(hasKeyboardFocus)] && [object hasKeyboardFocus]) flags |= 1;
  if ([object respondsToSelector:@selector(traits)] && ([object traits] & UIAccessibilityTraitHeader)) flags |= 2;
  return flags;
}

+ (NSArray<XCUIApplication *> *)foreground {
  __block NSArray *found = nil;
  Reach(^{ found = [[XCUIDevice.sharedDevice accessibilityInterface] activeForegroundApplications]; }, nil);
  return found ?: @[];
}

+ (BOOL)waitIdle:(XCUIApplication *)app runLoop:(double)runLoop animations:(double)animations {
  NSObject *process = [(id)app respondsToSelector:@selector(currentProcess)] ? [(id)app currentProcess] : nil;
  if (![process respondsToSelector:@selector(_notifyWhenMainRunLoopIsIdle:)] || ![process respondsToSelector:@selector(_notifyWhenAnimationsAreIdle:)]) return YES;
  if (!Await(runLoop, ^(void (^reply)(NSError *)) { [process _notifyWhenMainRunLoopIsIdle:reply]; })) return NO;
  return animations <= 0 || Await(animations, ^(void (^reply)(NSError *)) { [process _notifyWhenAnimationsAreIdle:reply]; });
}

+ (nullable NSData *)screenshot:(NSString *)type quality:(double)quality error:(NSError **)error {
  __block NSData *data = nil;
  if (!Reach(^{
    id encoding = [[NSClassFromString(@"XCTImageEncoding") alloc] initWithUniformTypeIdentifier:type compressionQuality:quality];
    data = [[[(id)XCUIScreen.mainScreen screenshotWithEncoding:encoding options:0] internalImage] data];
  }, error)) return nil;
  if (!data && error) *error = Failed(1, @"the screen could not be captured");
  return data;
}

@end
