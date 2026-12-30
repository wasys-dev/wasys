// SPDX-License-Identifier: MIT
// Tiny external Win32 input driver for CI verification of open_pe64_arcade.exe --interactive.
// Finds the live KwfexOpenPe64Arcade window from a separate PE32+ process and sends real
// external WM_MOUSEMOVE, WM_LBUTTONDOWN/UP, WM_KEYDOWN/UP (VK_RIGHT, VK_LEFT), waits for the
// title to update with score>=10, and sends VK_ESCAPE to exit cleanly.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    HWND hwnd = NULL;
    DWORD start = GetTickCount();
    while ((DWORD)(GetTickCount() - start) < 15000u) {
        hwnd = FindWindowA("KwfexOpenPe64Arcade", NULL);
        if (hwnd && IsWindow(hwnd)) break;
        hwnd = NULL;
        Sleep(20);
    }
    if (!hwnd) {
        printf("INPUT_DRIVER_DONE hwnd=0x0 status=1 err=window_not_found\n");
        return 1;
    }

    RECT cr;
    if (!GetClientRect(hwnd, &cr)) { cr.left = 0; cr.top = 0; cr.right = 320; cr.bottom = 240; }
    int cw = (cr.right - cr.left) > 0 ? (int)(cr.right - cr.left) : 320;
    int ch = (cr.bottom - cr.top) > 0 ? (int)(cr.bottom - cr.top) : 240;

    Sleep(100);
    LPARAM pt = MAKELPARAM(cw / 4, ch - 20);
    int ok_move = PostMessageA(hwnd, WM_MOUSEMOVE, 0, pt) ? 1 : 0;
    Sleep(50);
    int ok_down = PostMessageA(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, pt) ? 1 : 0;
    int ok_up = PostMessageA(hwnd, WM_LBUTTONUP, 0, pt) ? 1 : 0;
    Sleep(50);
    int ok_kr1 = PostMessageA(hwnd, WM_KEYDOWN, VK_RIGHT, 0) ? 1 : 0;
    Sleep(180);
    (void)PostMessageA(hwnd, WM_KEYUP, VK_RIGHT, 0);
    int ok_kl1 = PostMessageA(hwnd, WM_KEYDOWN, VK_LEFT, 0) ? 1 : 0;
    Sleep(90);
    (void)PostMessageA(hwnd, WM_KEYUP, VK_LEFT, 0);

    int saw_score = 0;
    DWORD sstart = GetTickCount();
    while ((DWORD)(GetTickCount() - sstart) < 6000u) {
        if (!IsWindow(hwnd)) break;
        char title[128] = {0};
        GetWindowTextA(hwnd, title, (int)sizeof(title) - 1);
        const char *sc = strstr(title, "score=");
        if (sc && atoi(sc + 6) >= 10) {
            saw_score = 1;
            break;
        }
        Sleep(20);
    }

    Sleep(60);
    int ok_esc = (IsWindow(hwnd) && PostMessageA(hwnd, WM_KEYDOWN, VK_ESCAPE, 0)) ? 1 : 0;
    int closed = 0;
    DWORD cstart = GetTickCount();
    while ((DWORD)(GetTickCount() - cstart) < 4000u) {
        if (!IsWindow(hwnd)) { closed = 1; break; }
        Sleep(20);
    }

    int pass = (ok_move && ok_down && ok_up && ok_kr1 && ok_kl1 && saw_score && ok_esc && closed);
    printf("INPUT_DRIVER_DONE hwnd=0x%llx cw=%d ch=%d sent_mouse=%d sent_click=%d sent_keys=%d saw_score=%d sent_escape=%d closed=%d status=%d\n",
           (unsigned long long)(uintptr_t)hwnd, cw, ch,
           ok_move, (ok_down && ok_up) ? 1 : 0, (ok_kr1 + ok_kl1),
           saw_score, ok_esc, closed, pass ? 0 : 2);
    return pass ? 0 : 2;
}
