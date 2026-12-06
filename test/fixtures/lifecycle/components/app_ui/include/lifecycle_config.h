#pragma once

/* Compile-time variant switch for the lifecycle fixture.
 *
 * 1 = correct page: page A deletes its periodic lv_timer in LV_EVENT_DELETE.
 * 0 = defect page:  the ONLY behavioural difference is that the timer is not
 *                   deleted, so it keeps ticking after A is destroyed.
 *
 * The integration test materializes two isolated project copies and rewrites
 * this value in each, so the two binaries can never be mixed up.
 */
#define LIFECYCLE_CLEANUP 1
