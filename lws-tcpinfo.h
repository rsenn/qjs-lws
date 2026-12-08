#ifndef QJS_LWS_TCPINFO_H
#define QJS_LWS_TCPINFO_H

#include <stdint.h>

/* kernel view of one TCP socket, see lwsjs_tcpinfo() */
struct lwsjs_tcpinfo {
  const char* state; /* ss(8) state name, e.g. "ESTAB" */
  uint64_t bytes_sent;
  uint64_t bytes_received;
  double rtt_ms; /* smoothed round-trip time */
};

int lwsjs_tcpinfo(int fd, struct lwsjs_tcpinfo* out);

#endif /* defined QJS_LWS_TCPINFO_H */
