#include "ui.h"
#include "ui_pages.h"

lv_obj_t *ui_start(lv_obj_t *parent)
{
    return ui_page_show(0, parent);
}
