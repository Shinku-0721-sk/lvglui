#include "ui_port.h"

#ifdef LVGLUI_HOST
/* 随着 ui_port.h 增加接口，在这里给 host 预览提供空实现（固件里这个 TU 是空的，
   真正的实现由 components/ui_port 提供）。
   如需在零重编下通过 --mock / --mock-file 注入多组测试数据，可按需引入：
     #include "ui_mock.h"
   并调用 lvglui_mock_has / lvglui_mock_num / lvglui_mock_bool / lvglui_mock_str
   （或 ui_mock_get_int / ui_mock_get_double / ui_mock_get_bool / ui_mock_get_str）
   读取运行时 KV 值（未命中时自动返回 fallback 默认值）。
   配合 --sim 虚拟时钟独立传感器模拟进程使用时，可在 lv_timer 回调中调用
   ui_mock_pop_msg / ui_mock_pop_msg_by_topic / ui_mock_msg_count / ui_mock_msg_dropped
   按 FIFO 顺序无损消费固定容量环形队列中的传感器消息。 */
#endif
