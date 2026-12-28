// Events on their way to testmanagerd, which plays one at a time. `Private.m` alone includes this; it needs no XCTest, so
// a test on a Mac can play testmanagerd.
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Codes that `Private.h` documents.
extern const NSInteger E2EFailureDelivered;
extern const NSInteger E2EFailureMissing;

/// One event, and how it ended. It ends once: an exception and a late reply can both say that it did.
@interface E2EEvent : NSObject
- (void)end:(nullable NSError *)failure;
/// Whether it ended within `seconds`.
- (BOOL)wait:(double)seconds;
@property (nonatomic, readonly, nullable) NSError *failure;
@end

@implementation E2EEvent {
  dispatch_semaphore_t _over;
  BOOL _ended;
}

- (instancetype)init {
  if ((self = [super init])) _over = dispatch_semaphore_create(0);
  return self;
}

- (void)end:(nullable NSError *)failure {
  @synchronized(self) {
    if (_ended) return;
    _ended = YES;
    _failure = failure;
  }
  dispatch_semaphore_signal(_over);
}

- (BOOL)wait:(double)seconds {
  if (dispatch_semaphore_wait(_over, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC))) != 0) return NO;
  dispatch_semaphore_signal(_over);
  return YES;
}

@end

static NSError *Failed(NSInteger code, NSString *message) {
  return [NSError errorWithDomain:@"e2e" code:code userInfo:@{NSLocalizedDescriptionKey: message}];
}

static NSError *_Nullable Raised(NS_NOESCAPE dispatch_block_t block) {
  @try {
    block();
    return nil;
  } @catch (NSException *exception) {
    return Failed(E2EFailureDelivered, [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason]);
  }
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

/// The event testmanagerd took and has not answered for yet. Only the main thread uses it.
static E2EEvent *_Nullable Outstanding;

/// Waits out the previous event for `seconds` at most. One that takes longer is given up, so it fails one input and not
/// every later one.
static BOOL Join(double seconds, NSError **error) {
  E2EEvent *event = Outstanding;
  Outstanding = nil;
  if (!event) return YES;
  if (![event wait:seconds]) {
    if (error) *error = Failed(1, @"the previous input never finished");
    return NO;
  }
  if (event.failure && error) *error = Failed(1, [@"the previous input failed: " stringByAppendingString:event.failure.localizedDescription]);
  return event.failure == nil;
}

typedef void (^E2EReply)(BOOL sent, NSError *_Nullable failure);

/// Hands an event over with `dispatch`, and returns on its reply or on what `confirm` waits for, whichever comes first.
/// An event is outstanding only once `dispatch` returned: after an exception there may never be a reply.
static BOOL Play(double seconds, void (^_Nullable confirm)(dispatch_block_t), void (NS_NOESCAPE ^dispatch)(E2EReply), NSError **error) {
  E2EEvent *event = [E2EEvent new];
  __block NSError *raised = nil;
  BOOL answered = Await(seconds, ^(void (^reply)(NSError *_Nullable)) {
    if (confirm) Raised(^{ confirm(^{ reply(nil); }); });
    raised = Raised(^{
      dispatch(^(BOOL sent, NSError *failure) {
        [event end:sent ? nil : failure ?: Failed(1, @"testmanagerd gave no reason")];
        reply(nil);
      });
    });
    if (raised) return reply(nil);
    Outstanding = event;
  });
  if (raised) {
    if (error) *error = raised;
    return NO;
  }
  if (!answered) {
    if (error) *error = Failed(E2EFailureDelivered, @"the input was not confirmed in time");
    return NO;
  }
  if (![event wait:0]) return YES;
  // Already answered, so a refusal belongs to this event.
  Outstanding = nil;
  if (event.failure && error) *error = Failed(E2EFailureDelivered, [@"the input failed: " stringByAppendingString:event.failure.localizedDescription]);
  return event.failure == nil;
}

NS_ASSUME_NONNULL_END
