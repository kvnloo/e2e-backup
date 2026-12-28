// Plays testmanagerd for `ios-runner/Runner/Pending.h`. Prints what went wrong and exits with 1.
#import "Pending.h"

const NSInteger E2EFailureDelivered = 2;
const NSInteger E2EFailureMissing = 3;

static void Check(BOOL holds, NSString *what) {
  if (holds) return;
  fprintf(stderr, "%s\n", what.UTF8String);
  exit(1);
}

int main(void) {
  @autoreleasepool {
    __block NSError *error = nil;
    __block E2EReply late = nil;
    BOOL (^play)(void (^)(E2EReply)) = ^(void (^dispatch)(E2EReply)) { return Play(60, nil, dispatch, &error); };
    void (^works)(E2EReply) = ^(E2EReply reply) { reply(YES, nil); };

    BOOL sent = play(^(E2EReply reply) {
      late = reply;
      [NSException raise:@"Broken" format:@"before it was sent"];
    });
    Check(!sent && error.code == E2EFailureDelivered && [error.localizedDescription containsString:@"before it was sent"], @"the exception is the failure");
    Check(Join(0, &error), @"an event that raised must not hold up the next one");
    Check(play(works), @"the next event is sent");
    late(NO, nil);
    late(YES, nil);
    Check(Join(0, &error), @"a reply after the exception belongs to no later event");

    sent = play(^(E2EReply reply) {
      reply(YES, nil);
      [NSException raise:@"Broken" format:@"after the reply"];
    });
    Check(!sent && Join(0, &error), @"a reply and then an exception end one event once");

    Check(!play(^(E2EReply reply) { reply(NO, Failed(1, @"refused")); }) && error.code == E2EFailureDelivered, @"a refusal is this event's");

    // The app confirms before testmanagerd replies, whose refusal then belongs to the event before.
    sent = Play(60, ^(dispatch_block_t confirm) { confirm(); }, ^(E2EReply reply) { late = reply; }, &error);
    Check(sent && Outstanding, @"a confirmed event is outstanding until its reply");
    late(NO, Failed(1, @"refused late"));
    Check(!Join(0, &error) && error.code == 1 && [error.localizedDescription containsString:@"refused late"], @"the next input hears of it");

    sent = Play(60, ^(dispatch_block_t confirm) { confirm(); }, ^(E2EReply reply) {}, &error);
    Check(sent && !Join(0, &error), @"an event without a reply fails the input after it");
    Check(Join(0, &error) && play(works), @"and no other");
  }
  return 0;
}
