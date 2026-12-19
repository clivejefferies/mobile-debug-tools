#import <UIKit/UIKit.h>
#import <Security/Security.h>
#import <CommonCrypto/CommonDigest.h>
#include <unistd.h>

static NSString *ComputeLeafSpkiSha256(SecTrustRef trust) {
  CFArrayRef chain = SecTrustCopyCertificateChain(trust);
  if (!chain || CFArrayGetCount(chain) == 0) {
    if (chain) CFRelease(chain);
    return nil;
  }
  SecCertificateRef leaf = (SecCertificateRef)CFArrayGetValueAtIndex(chain, 0);
  SecKeyRef pubKey = SecCertificateCopyKey(leaf);
  CFRelease(chain);
  if (!pubKey) return nil;
  CFDataRef rawKey = SecKeyCopyExternalRepresentation(pubKey, NULL);
  CFRelease(pubKey);
  if (!rawKey) return nil;

  // ASN.1 SubjectPublicKeyInfo header for 2048-bit RSA public keys (RFC 7469)
  static const uint8_t rsa2048Header[24] = {
    0x30, 0x82, 0x01, 0x22, 0x30, 0x0d, 0x06, 0x09,
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00, 0x03, 0x82, 0x01, 0x0f, 0x00
  };
  NSMutableData *spki = [NSMutableData dataWithBytes:rsa2048Header length:sizeof(rsa2048Header)];
  [spki appendData:(__bridge NSData *)rawKey];
  CFRelease(rawKey);

  uint8_t digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(spki.bytes, (CC_LONG)spki.length, digest);
  NSData *digestData = [NSData dataWithBytes:digest length:CC_SHA256_DIGEST_LENGTH];
  return [digestData base64EncodedStringWithOptions:0];
}

@interface PinningDelegate : NSObject <NSURLSessionDelegate>
@property(copy, nonatomic) NSString *expectedSpkiSha256;
@property(nonatomic) BOOL pinMismatch;
@end

@implementation PinningDelegate
- (void)URLSession:(NSURLSession *)session
    didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
      completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))completionHandler {
  if (![challenge.protectionSpace.authenticationMethod isEqualToString:NSURLAuthenticationMethodServerTrust]) {
    completionHandler(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    return;
  }
  SecTrustRef trust = challenge.protectionSpace.serverTrust;
  CFErrorRef trustErr = NULL;
  if (!SecTrustEvaluateWithError(trust, &trustErr)) {
    if (trustErr) CFRelease(trustErr);
    completionHandler(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
    return;
  }
  if (self.expectedSpkiSha256.length > 0) {
    NSString *actual = ComputeLeafSpkiSha256(trust);
    if (![actual isEqualToString:self.expectedSpkiSha256]) {
      self.pinMismatch = YES;
      completionHandler(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
      return;
    }
  }
  NSURLCredential *cred = [NSURLCredential credentialForTrust:trust];
  completionHandler(NSURLSessionAuthChallengeUseCredential, cred);
}
@end

@interface HttpInspectionApp : UIResponder <UIApplicationDelegate>
@property(strong, nonatomic) UIWindow *window;
@property(strong, nonatomic) UILabel *modeLabel;
@property(strong, nonatomic) UILabel *statusLabel;
@property(strong, nonatomic) UILabel *detailLabel;
@end

@implementation HttpInspectionApp
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
  self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
  UIViewController *controller = [UIViewController new];
  controller.view.backgroundColor = UIColor.whiteColor;
  self.window.rootViewController = controller;

  UILabel *ready = [[UILabel alloc] initWithFrame:CGRectMake(24, 120, 340, 40)];
  ready.text = @"HTTP Inspection Fixture";
  ready.accessibilityIdentifier = @"fixture-ready";
  [controller.view addSubview:ready];

  self.modeLabel = [[UILabel alloc] initWithFrame:CGRectMake(24, 170, 340, 40)];
  self.modeLabel.text = @"MODE idle";
  self.modeLabel.accessibilityIdentifier = @"http-mode";
  [controller.view addSubview:self.modeLabel];

  self.statusLabel = [[UILabel alloc] initWithFrame:CGRectMake(24, 220, 340, 40)];
  self.statusLabel.text = @"STATUS idle";
  self.statusLabel.accessibilityIdentifier = @"http-status";
  [controller.view addSubview:self.statusLabel];

  self.detailLabel = [[UILabel alloc] initWithFrame:CGRectMake(24, 270, 340, 60)];
  self.detailLabel.numberOfLines = 2;
  self.detailLabel.text = @"DETAIL waiting";
  self.detailLabel.accessibilityIdentifier = @"http-detail";
  [controller.view addSubview:self.detailLabel];

  UIButton *runBtn = [UIButton buttonWithType:UIButtonTypeSystem];
  runBtn.frame = CGRectMake(24, 350, 300, 52);
  [runBtn setTitle:@"Run configured request" forState:UIControlStateNormal];
  runBtn.accessibilityIdentifier = @"run-request";
  [runBtn addTarget:self action:@selector(runConfiguredRequest) forControlEvents:UIControlEventTouchUpInside];
  [controller.view addSubview:runBtn];

  [self.window makeKeyAndVisible];

  NSDictionary<NSString *, NSString *> *cfg = [self effectiveConfig];
  if (cfg[@"MCP_TARGET_URL"].length > 0 && ![cfg[@"MCP_WAIT_FOR_TAP"] isEqualToString:@"1"]) {
    [self runConfiguredRequest];
  }
  return YES;
}

- (NSDictionary<NSString *, NSString *> *)effectiveConfig {
  NSMutableDictionary<NSString *, NSString *> *merged = [NSMutableDictionary new];
  NSString *cfgPath = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/mcp-config.json"];
  NSData *data = [NSData dataWithContentsOfFile:cfgPath];
  if (data) {
    NSDictionary *json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if ([json isKindOfClass:NSDictionary.class]) {
      for (NSString *k in json) {
        if ([json[k] isKindOfClass:NSString.class]) merged[k] = json[k];
      }
    }
  }
  NSDictionary<NSString *, NSString *> *env = NSProcessInfo.processInfo.environment;
  for (NSString *k in env) {
    if ([k hasPrefix:@"MCP_"]) merged[k] = env[k];
  }
  return merged;
}

- (void)runConfiguredRequest {
  NSDictionary<NSString *, NSString *> *env = [self effectiveConfig];
  NSString *urlStr = env[@"MCP_TARGET_URL"] ?: @"";
  NSString *mode = env[@"MCP_MODE"] ?: @"standard_https";
  NSString *runTag = env[@"MCP_RUN_TAG"] ?: @"run";
  NSString *proxySpec = env[@"MCP_HTTP_PROXY"] ?: @"";
  NSString *pinSpki = env[@"MCP_PIN_SPKI"] ?: @"";
  BOOL instrument = [env[@"MCP_INSTRUMENT"] isEqualToString:@"1"];
  NSString *instrOutPath = env[@"MCP_INSTRUMENT_FILE"] ?: @"";

  if (urlStr.length == 0) {
    self.statusLabel.text = @"STATUS missing_url";
    return;
  }
  if ([mode isEqualToString:@"pinned_https"] && pinSpki.length == 0) {
    self.statusLabel.text = [NSString stringWithFormat:@"STATUS ERROR MISSING_PIN_SPKI %@", runTag];
    self.detailLabel.text = @"DETAIL pinned_https requires non-empty MCP_PIN_SPKI";
    return;
  }

  self.modeLabel.text = [NSString stringWithFormat:@"MODE %@ %@", mode, runTag];
  self.statusLabel.text = [NSString stringWithFormat:@"STATUS running %@", runTag];
  self.detailLabel.text = @"DETAIL starting";

  NSURLSessionConfiguration *config = [NSURLSessionConfiguration ephemeralSessionConfiguration];
  config.timeoutIntervalForRequest = 8.0;
  config.timeoutIntervalForResource = 10.0;

  if ([mode isEqualToString:@"direct_bypass"]) {
    config.connectionProxyDictionary = @{};
  } else if (proxySpec.length > 0) {
    NSArray<NSString *> *parts = [proxySpec componentsSeparatedByString:@":"];
    if (parts.count == 2) {
      NSString *proxyHost = parts[0];
      NSNumber *proxyPort = @([parts[1] integerValue]);
      config.connectionProxyDictionary = @{
        @"HTTPEnable": @1,
        @"HTTPProxy": proxyHost,
        @"HTTPPort": proxyPort,
        @"HTTPSEnable": @1,
        @"HTTPSProxy": proxyHost,
        @"HTTPSPort": proxyPort
      };
    }
  }

  PinningDelegate *delegate = nil;
  if ([mode isEqualToString:@"pinned_https"] && pinSpki.length > 0) {
    delegate = [PinningDelegate new];
    delegate.expectedSpkiSha256 = pinSpki;
  }

  NSURLSession *session = delegate
      ? [NSURLSession sessionWithConfiguration:config delegate:delegate delegateQueue:nil]
      : [NSURLSession sessionWithConfiguration:config];

  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:urlStr]];
  req.HTTPMethod = @"POST";
  [req setValue:@"application/json; charset=utf-8" forHTTPHeaderField:@"Content-Type"];
  [req setValue:@"Bearer ios-header-secret-222" forHTTPHeaderField:@"Authorization"];
  [req setValue:@"sid=ios-cookie-secret-333" forHTTPHeaderField:@"Cookie"];
  [req setValue:mode forHTTPHeaderField:@"X-Fixture-Mode"];
  NSString *reqBody = @"{\"item\":\"widget\",\"apiKey\":\"ios-body-secret-555\",\"qty\":2}";
  req.HTTPBody = [reqBody dataUsingEncoding:NSUTF8StringEncoding];

  int64_t startedAtMs = (int64_t)([[NSDate date] timeIntervalSince1970] * 1000.0);

  [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    int64_t completedAtMs = (int64_t)([[NSDate date] timeIntervalSince1970] * 1000.0);
    NSHTTPURLResponse *httpRes = [response isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)response : nil;
    NSString *respBody = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;

    NSString *networkErr = nil;
    NSString *errDetail = nil;
    NSString *uiStatus = nil;
    NSString *uiDetail = nil;

    if (error) {
      if (delegate && delegate.pinMismatch) {
        networkErr = @"PIN_MISMATCH";
        errDetail = @"SPKI pin mismatch during URLSession serverTrust evaluation";
      } else {
        networkErr = [NSString stringWithFormat:@"NSURLError_%ld", (long)error.code];
        errDetail = error.localizedDescription ?: @"NSURLSession error";
      }
      uiStatus = [NSString stringWithFormat:@"STATUS ERROR %@ %@", networkErr, runTag];
      uiDetail = [NSString stringWithFormat:@"DETAIL %@", errDetail];
    } else {
      NSInteger code = httpRes ? httpRes.statusCode : 0;
      uiStatus = [NSString stringWithFormat:@"STATUS HTTP %ld %@", (long)code, runTag];
      uiDetail = [NSString stringWithFormat:@"DETAIL durationMs=%lld", (long long)(completedAtMs - startedAtMs)];
    }

    if (instrument && ![mode isEqualToString:@"direct_bypass"]) {
      id resHeadersObj = [NSNull null];
      if (httpRes && httpRes.allHeaderFields.count > 0) {
        NSMutableDictionary *cleanResHeaders = [NSMutableDictionary new];
        for (id key in httpRes.allHeaderFields) {
          cleanResHeaders[[NSString stringWithFormat:@"%@", key]] = [NSString stringWithFormat:@"%@", httpRes.allHeaderFields[key]];
        }
        resHeadersObj = cleanResHeaders;
      }
      NSDictionary *evt = @{
        @"method": @"POST",
        @"url": urlStr,
        @"statusCode": httpRes ? @(httpRes.statusCode) : [NSNull null],
        @"networkError": networkErr ?: [NSNull null],
        @"errorDetail": errDetail ?: [NSNull null],
        @"startedAtMs": @(startedAtMs),
        @"completedAtMs": @(completedAtMs),
        @"appId": NSBundle.mainBundle.bundleIdentifier ?: @"tools.mobiledebug.httpinspectionfixture",
        @"pid": @(getpid()),
        @"requestHeaders": @{
          @"Content-Type": @"application/json; charset=utf-8",
          @"Authorization": @"Bearer ios-header-secret-222",
          @"Cookie": @"sid=ios-cookie-secret-333"
        },
        @"responseHeaders": resHeadersObj,
        @"requestBody": reqBody,
        @"responseBody": respBody ?: [NSNull null]
      };
      NSData *jsonData = [NSJSONSerialization dataWithJSONObject:evt options:0 error:nil];
      if (jsonData) {
        NSString *jsonStr = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
        NSString *line = [NSString stringWithFormat:@"MCP_HTTP_INSTRUMENTATION %@", jsonStr];
        NSLog(@"%@", line);
        if (instrOutPath.length > 0) {
          NSString *withNewline = [line stringByAppendingString:@"\n"];
          if ([[NSFileManager defaultManager] fileExistsAtPath:instrOutPath]) {
            NSFileHandle *fh = [NSFileHandle fileHandleForWritingAtPath:instrOutPath];
            [fh seekToEndOfFile];
            [fh writeData:[withNewline dataUsingEncoding:NSUTF8StringEncoding]];
            [fh closeFile];
          } else {
            [withNewline writeToFile:instrOutPath atomically:YES encoding:NSUTF8StringEncoding error:nil];
          }
        }
      }
    }

    dispatch_async(dispatch_get_main_queue(), ^{
      self.statusLabel.text = uiStatus;
      self.detailLabel.text = uiDetail;
    });
    [session finishTasksAndInvalidate];
  }] resume];
}
@end

int main(int argc, char **argv) {
  @autoreleasepool {
    return UIApplicationMain(argc, argv, nil, NSStringFromClass(HttpInspectionApp.class));
  }
}
