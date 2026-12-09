/*
 * Calc2Computer - TI-84 Plus CE client
 * CE C SDK / CEdev, 9600 baud USB CDC serial.
 *
 * Protocol:
 *   CALC_HELLO -> APP_HELLO -> CALC_CONFIRM -> APP_ACK
 *   Q|question, S|search, NEW_CHAT
 *   A_BEGIN, A_DATA|payload, A_END, A_ERROR|message
 *   A_DATA escapes: ~~ = '~', ~n = newline.
 */
#include <ti/screen.h>
#include <ti/getcsc.h>
#include <usbdrvce.h>
#include <srldrvce.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>

#define SERIAL_BAUD       9600
#define SRL_BUFFER_SIZE   512
#define SERIAL_LINE_SIZE  192
#define TX_LINE_SIZE      128
#define QUESTION_MAX      92
#define ANSWER_MAX        4800
#define READER_LINE_MAX   140
#define READER_WIDTH     38
#define READER_ROWS      16
#define SCREEN_ROWS      30

static srl_device_t serial_device;
static uint8_t srl_buffer[SRL_BUFFER_SIZE];
static volatile bool configure_pending = false;
static volatile bool disconnect_pending = false;
static bool serial_ready = false;
static bool link_verified = false;

static char serial_line[SERIAL_LINE_SIZE];
static unsigned serial_line_len = 0;
static char answer[ANSWER_MAX + 1];
static unsigned answer_len = 0;
static bool receiving_answer = false;
static bool reader_mode = false;
static char reader_lines[READER_LINE_MAX][READER_WIDTH + 1];
static unsigned reader_line_count = 0;
static unsigned reader_scroll = 0;
static unsigned menu_selection = 0;

/* This is the standard CEdev scan-code-to-ALPHA-character map. */
static const char alpha_chars[] =
    "\0\0\0\0\0\0\0\0\0\0\"WRMH\0\0?[VQLG\0\0:ZUPKFC\0 YTOJEB\0\0 XSNIDA\0\0\0\0\0\0\0\0";

/*
 * Use pixel-positioned small-font drawing, not homescreen cursor rows.
 * The homescreen cursor API can wrap at the bottom edge when a long row is
 * cleared. The CE display is 320x240; small-font rows are 8 pixels high.
 */
#define SCREEN_COLUMNS 40

static void draw_pixel_line(uint8_t y, const char *text, unsigned max_chars) {
    char blank[SCREEN_COLUMNS + 1];
    char clipped[SCREEN_COLUMNS + 1];
    unsigned i = 0;

    memset(blank, ' ', SCREEN_COLUMNS);
    blank[SCREEN_COLUMNS] = '\0';
    os_FontDrawText(blank, 0, y);

    if (!text) return;
    while (text[i] && i < max_chars && i < SCREEN_COLUMNS) {
        clipped[i] = text[i];
        i++;
    }
    clipped[i] = '\0';
    os_FontDrawText(clipped, 0, y);
}

static void draw_line(unsigned row, const char *text) {
    if (row >= SCREEN_ROWS) return;
    draw_pixel_line((uint8_t)(row * 8), text, SCREEN_COLUMNS);
}

static void clear_screen(void) {
    os_ClrLCDFull();
}

static void show_home(const char *status) {
    static const char *items[] = {
        "Ask Duck.ai",
        "Search the web",
        "Read latest answer",
        "Start a new chat",
        "Connection status"
    };
    unsigned i;
    char line[56];

    clear_screen();
    draw_line(0, "CALC2COMPUTER  /  TI-84 PLUS CE");
    draw_line(2, link_verified ? "USB LINK: VERIFIED" :
                 (serial_ready ? "USB OPEN - VERIFYING LINK" : "USB: WAITING FOR COMPUTER"));
    draw_line(4, status ? status : "Ready");
    draw_line(6, "MAIN MENU  -  UP/DOWN + ENTER");
    for (i = 0; i < 5; i++) {
        sprintf(line, "%c %s", i == menu_selection ? '>' : ' ', items[i]);
        draw_line(8 + i * 2, line);
    }
    draw_line(20, "ALPHA: letters   2ND+ALPHA: lock");
    draw_line(22, "ENTER: select   CLEAR: exit");
    draw_line(24, "Questions continue in the same chat.");
    draw_line(26, "Use menu item 4 to start a fresh chat.");
}

static void rebuild_reader_lines(void) {
    unsigned pos = 0;
    reader_line_count = 0;

    while (pos < answer_len && reader_line_count < READER_LINE_MAX) {
        unsigned start = pos;
        unsigned end = pos;
        unsigned last_space = (unsigned)-1;

        while (end < answer_len && answer[end] != '\n' &&
               end - start < READER_WIDTH) {
            if (answer[end] == ' ') last_space = end;
            end++;
        }

        if (end < answer_len && answer[end] != '\n' &&
            end - start == READER_WIDTH &&
            last_space != (unsigned)-1 && last_space > start) {
            end = last_space;
        }

        {
            unsigned length = end - start;
            if (length > READER_WIDTH) length = READER_WIDTH;
            memcpy(reader_lines[reader_line_count], answer + start, length);
            reader_lines[reader_line_count][length] = '\0';
            reader_line_count++;
        }

        pos = end;
        while (pos < answer_len && answer[pos] == ' ') pos++;
        if (pos < answer_len && answer[pos] == '\n') pos++;
    }

    if (!reader_line_count) {
        strcpy(reader_lines[0], "No answer text received.");
        reader_line_count = 1;
    }
    if (reader_scroll >= reader_line_count) reader_scroll = reader_line_count - 1;
}

static void render_reader(void) {
    unsigned i;
    char page_info[56];

    /* Full-screen transition: clear first, then paint fixed non-overlapping rows. */
    clear_screen();
    draw_pixel_line(0, "CALC2COMPUTER  /  ANSWER READER", SCREEN_COLUMNS);
    for (i = 0; i < READER_ROWS; i++) {
        unsigned line_index = reader_scroll + i;
        if (line_index < reader_line_count)
            draw_pixel_line((uint8_t)(16 + i * 12),
                reader_lines[line_index], READER_WIDTH);
    }
    sprintf(page_info, "LINE %u/%u  %u CHARS",
        reader_scroll + 1, reader_line_count, answer_len);
    draw_pixel_line(205, page_info, SCREEN_COLUMNS);
    draw_pixel_line(217, "UP/DOWN: line  LEFT/RIGHT: page", SCREEN_COLUMNS);
    draw_pixel_line(229, "2ND OR CLEAR: MAIN MENU", SCREEN_COLUMNS);
}

static bool send_serial_line(const char *line) {
    char output[TX_LINE_SIZE];
    size_t length = strlen(line);
    size_t sent = 0;
    unsigned attempts = 0;

    if (!serial_ready || length + 1 > sizeof(output)) return false;
    memcpy(output, line, length);
    output[length++] = '\n';

    while (sent < length && attempts < 100) {
        int written = srl_Write(&serial_device, output + sent, length - sent);
        if (written < 0) return false;
        if (written > 0) sent += (size_t)written;
        else usb_HandleEvents();
        attempts++;
    }
    return sent == length;
}

static void append_answer_char(char c) {
    /* Normalize incoming text before it reaches the fixed-pitch LCD renderer. */
    if (c == '\r') return;
    if (c == '\t') c = ' ';
    if ((unsigned char)c < 32 && c != '\n') return;
    if (answer_len < ANSWER_MAX) {
        answer[answer_len++] = c;
        answer[answer_len] = '\0';
    }
}
static void handle_data_payload(const char *payload) {
    while (*payload) {
        if (*payload == '~' && payload[1]) {
            if (payload[1] == 'n') append_answer_char('\n');
            else if (payload[1] == '~') append_answer_char('~');
            else append_answer_char(payload[1]);
            payload += 2;
        } else {
            append_answer_char(*payload++);
        }
    }
}

static void handle_serial_line(const char *line) {
    if (strcmp(line, "APP_HELLO") == 0 && serial_ready) {
        if (send_serial_line("CALC_CONFIRM")) show_home("Computer replied; confirming link...");
    } else if (strcmp(line, "APP_ACK") == 0 && serial_ready) {
        link_verified = true;
        show_home("Two-way USB connection verified.");
    } else if (strcmp(line, "A_BEGIN") == 0) {
        answer_len = 0;
        answer[0] = '\0';
        receiving_answer = true;
        reader_mode = false;
        show_home("Receiving answer from computer...");
    } else if (strncmp(line, "A_DATA|", 7) == 0 && receiving_answer) {
        handle_data_payload(line + 7);
    } else if (strcmp(line, "A_END") == 0 && receiving_answer) {
        receiving_answer = false;
        rebuild_reader_lines();
        reader_scroll = 0;
        reader_mode = true;
        render_reader();
        send_serial_line("ACK|ANSWER_RECEIVED");
    } else if (strncmp(line, "A_ERROR|", 8) == 0) {
        answer_len = 0;
        answer[0] = '\0';
        handle_data_payload(line + 8);
        rebuild_reader_lines();
        reader_mode = true;
        render_reader();
    } else if (strcmp(line, "PONG") == 0) {
        show_home("Computer replied: PONG");
    } else if (strncmp(line, "STATUS|", 7) == 0) {
        show_home("Computer app is responding.");
    }
}

static void poll_serial(void) {
    char incoming[80];
    int count = srl_Read(&serial_device, incoming, sizeof(incoming));
    int i;

    if (count < 0) {
        serial_ready = false;
        link_verified = false;
        show_home("Serial read error. Reconnect USB.");
        return;
    }

    for (i = 0; i < count; i++) {
        char ch = incoming[i];
        if (ch == '\r') continue;
        if (ch == '\n') {
            serial_line[serial_line_len] = '\0';
            if (serial_line_len) handle_serial_line(serial_line);
            serial_line_len = 0;
        } else if (serial_line_len < sizeof(serial_line) - 1) {
            serial_line[serial_line_len++] = ch;
        } else {
            serial_line_len = 0;
        }
    }
}

static char plain_key_character(uint8_t key) {
    switch (key) {
        case sk_0: return '0'; case sk_1: return '1';
        case sk_2: return '2'; case sk_3: return '3';
        case sk_4: return '4'; case sk_5: return '5';
        case sk_6: return '6'; case sk_7: return '7';
        case sk_8: return '8'; case sk_9: return '9';
        case sk_Add: return '+'; case sk_Sub: return '-';
        case sk_Mul: return '*'; case sk_Div: return '/';
        case sk_DecPnt: return '.'; case sk_Comma: return ',';
        case sk_LParen: return '('; case sk_RParen: return ')';
        case sk_Power: return '^'; case sk_GraphVar: return 'x';
        case sk_Chs: return '-';
        default: return 0;
    }
}

#define INPUT_CHAR_WIDTH 8
#define INPUT_LINE_WIDTH 38
#define INPUT_TEXT_Y 48
#define INPUT_TEXT_STEP 12

static unsigned make_input_visible(const char *value, unsigned cursor, char *visible) {
    unsigned length = (unsigned)strlen(value), i, out = 0;
    for (i = 0; i < length && out < QUESTION_MAX + 1; i++) {
        if (i == cursor) visible[out++] = '|';
        visible[out++] = value[i];
    }
    if (cursor == length && out < QUESTION_MAX + 2) visible[out++] = '|';
    visible[out] = '\0';
    return out;
}

static void draw_input_cells(const char *value, unsigned cursor,
                             unsigned first, unsigned end) {
    char visible[QUESTION_MAX + 3];
    unsigned length = make_input_visible(value, cursor, visible);
    unsigned i;
    if (end < length) end = length;
    for (i = first; i < end; i++) {
        char glyph[2];
        unsigned row = i / INPUT_LINE_WIDTH;
        unsigned col = i % INPUT_LINE_WIDTH;
        glyph[0] = i < length ? visible[i] : ' ';
        glyph[1] = '\0';
        os_FontDrawText(glyph, (uint8_t)(col * INPUT_CHAR_WIDTH),
                        (uint8_t)(INPUT_TEXT_Y + row * INPUT_TEXT_STEP));
    }
}

static void draw_input_status(bool alpha_lock, bool alpha_once) {
    draw_line(12, alpha_lock ? "ALPHA LOCK: ON" :
        (alpha_once ? "ALPHA: NEXT KEY IS A LETTER" : "ALPHA: OFF"));
}

static void draw_input(const char *prompt, const char *value,
                       unsigned cursor, bool alpha_lock, bool alpha_once) {
    clear_screen();
    draw_line(0, "CALC2COMPUTER  /  INPUT");
    draw_line(3, prompt);
    draw_input_cells(value, cursor, 0, QUESTION_MAX + 2);
    draw_input_status(alpha_lock, alpha_once);
    draw_line(16, "ALPHA: one letter   2ND then ALPHA: lock");
    draw_line(18, "LEFT/RIGHT: move cursor");
    draw_line(20, "DEL: backspace   ENTER: send");
    draw_line(22, "CLEAR: cancel input");
}

static bool get_text_input(const char *prompt, char *out, unsigned max_len) {
    unsigned length = 0;
    unsigned cursor = 0;
    uint8_t key;
    bool alpha_once = false;
    bool alpha_lock = false;
    bool second_pending = false;

    out[0] = '\0';
    draw_input(prompt, out, cursor, alpha_lock, alpha_once);

    while (1) {
        usb_HandleEvents();
        if (serial_ready) poll_serial();

        key = os_GetCSC();
        if (!key) continue;

        if (key == sk_Enter) break;
        if (key == sk_Clear) return false;

        if (key == sk_2nd) {
            second_pending = true;
            continue;
        }

        if (key == sk_Alpha) {
            if (second_pending) {
                alpha_lock = !alpha_lock;
                alpha_once = false;
            } else if (alpha_lock) {
                alpha_lock = false;
                alpha_once = false;
            } else {
                alpha_once = true;
            }
            second_pending = false;
            draw_input_status(alpha_lock, alpha_once);
            continue;
        }
        second_pending = false;

        if (key == sk_Del) {
            unsigned old_cursor = cursor;
            char visible_before[QUESTION_MAX + 3];
            unsigned old_visible = make_input_visible(out, cursor, visible_before);
            if (cursor < length) {
                memmove(out + cursor, out + cursor + 1, length - cursor);
                length--;
                out[length] = '\0';
            } else if (cursor > 0) {
                cursor--;
                memmove(out + cursor, out + cursor + 1, length - cursor);
                length--;
                out[length] = '\0';
            }
            {
                char visible_after[QUESTION_MAX + 3];
                unsigned now_visible = make_input_visible(out, cursor, visible_after);
                unsigned first = old_cursor < cursor ? old_cursor : cursor;
                unsigned end = old_visible > now_visible ? old_visible : now_visible;
                draw_input_cells(out, cursor, first, end);
            }
            continue;
        }
        if (key == sk_Left || key == sk_Right) {
            unsigned old_cursor = cursor;
            if (key == sk_Left && cursor) cursor--;
            if (key == sk_Right && cursor < length) cursor++;
            {
                unsigned first = old_cursor < cursor ? old_cursor : cursor;
                unsigned end = (old_cursor > cursor ? old_cursor : cursor) + 1;
                draw_input_cells(out, cursor, first, end);
            }
            continue;
        }

        {
            char ch = 0;
            unsigned old_cursor = cursor;
            char visible_before[QUESTION_MAX + 3];
            unsigned old_visible = make_input_visible(out, cursor, visible_before);
            if ((alpha_once || alpha_lock) &&
                key < sizeof(alpha_chars) - 1 && alpha_chars[key]) {
                ch = alpha_chars[key];
            } else {
                ch = plain_key_character(key);
            }

            if (ch && length < max_len) {
                memmove(out + cursor + 1, out + cursor, length - cursor + 1);
                out[cursor++] = ch;
                length++;
            }

            {
                char visible_after[QUESTION_MAX + 3];
                unsigned now_visible = make_input_visible(out, cursor, visible_after);
                unsigned end = old_visible > now_visible ? old_visible : now_visible;
                draw_input_cells(out, cursor, old_cursor, end);
            }
        }
        if (alpha_once) alpha_once = false;
        draw_input_status(alpha_lock, alpha_once);
    }

    return length > 0;
}

static void start_request(bool is_search) {
    char query[QUESTION_MAX + 1];
    char command[TX_LINE_SIZE];

    if (!link_verified) {
        show_home("Wait for the verified computer link first.");
        return;
    }
    if (!get_text_input(is_search ? "DUCKDUCKGO SEARCH QUERY:" : "ASK DUCK.AI:",
                        query, QUESTION_MAX)) {
        show_home("Input cancelled.");
        return;
    }

    sprintf(command, "%s|%s", is_search ? "S" : "Q", query);
    if (send_serial_line(command)) {
        show_home(is_search ? "Searching DuckDuckGo..." : "Sending to current Duck.ai chat...");
    } else {
        show_home("Could not send. Check USB connection.");
    }
}

static usb_error_t handle_usb_event(
    usb_event_t event,
    void *event_data,
    usb_callback_data_t *callback_data
) {
    usb_error_t error = srl_UsbEventCallback(event, event_data, callback_data);
    if (error != USB_SUCCESS) return error;

    if (event == USB_HOST_CONFIGURE_EVENT) {
        configure_pending = true;
    } else if (event == USB_DEVICE_DISCONNECTED_EVENT) {
        usb_device_t device = event_data;
        if (device == serial_device.dev) {
            srl_Close(&serial_device);
            disconnect_pending = true;
        }
    }
    return USB_SUCCESS;
}

int main(void) {
    uint8_t key;

    os_FontSelect(os_SmallFont);
    clear_screen();
    draw_line(0, "CALC2COMPUTER");
    draw_line(2, "Initializing USB...");

    {
        usb_error_t error = usb_Init(handle_usb_event, NULL,
            srl_GetCDCStandardDescriptors(), USB_DEFAULT_INIT_FLAGS);
        if (error != USB_SUCCESS) {
            clear_screen();
            draw_line(0, "USB INIT FAILED");
            draw_line(2, "Check CEdev USB libraries.");
            while (os_GetCSC() != sk_Clear) usb_HandleEvents();
            usb_Cleanup();
            return 1;
        }
    }

    show_home("Waiting for the web app...");
    while (1) {
        usb_HandleEvents();

        if (configure_pending && !serial_ready) {
            usb_device_t host;
            srl_error_t error;
            configure_pending = false;
            host = usb_FindDevice(NULL, NULL, USB_SKIP_HUBS);

            if (host) {
                error = srl_Open(&serial_device, host, srl_buffer,
                    sizeof(srl_buffer), SRL_INTERFACE_ANY, SERIAL_BAUD);
                if (error == SRL_SUCCESS) {
                    serial_ready = true;
                    link_verified = false;
                    show_home("USB open. Verifying both directions...");
                    send_serial_line("CALC_HELLO");
                } else {
                    char message[48];
                    sprintf(message, "Serial open error: %d", error);
                    show_home(message);
                }
            } else {
                show_home("USB host not found. Replug the cable.");
            }
        }

        if (disconnect_pending) {
            disconnect_pending = false;
            serial_ready = false;
            link_verified = false;
            receiving_answer = false;
            show_home("USB disconnected. Waiting...");
        }

        if (serial_ready) poll_serial();

        key = os_GetCSC();
        if (key == sk_Clear) {
            if (reader_mode) {
                reader_mode = false;
                show_home("Back at the main menu.");
                continue;
            }
            break;
        }

        if (reader_mode) {
            if (key == sk_Up && reader_scroll > 0) {
                reader_scroll--;
                render_reader();
            } else if (key == sk_Down &&
                       reader_scroll + READER_ROWS < reader_line_count) {
                reader_scroll++;
                render_reader();
            } else if (key == sk_Left && reader_scroll > 0) {
                reader_scroll = reader_scroll > READER_ROWS ?
                    reader_scroll - READER_ROWS : 0;
                render_reader();
            } else if (key == sk_Right &&
                       reader_scroll + READER_ROWS < reader_line_count) {
                reader_scroll += READER_ROWS;
                if (reader_scroll + READER_ROWS > reader_line_count)
                    reader_scroll = reader_line_count - READER_ROWS;
                render_reader();
            } else if (key == sk_2nd || key == sk_Enter) {
                reader_mode = false;
                show_home("Back at the main menu.");
            }
        } else {
            if (key == sk_Up) {
                menu_selection = menu_selection ? menu_selection - 1 : 4;
                show_home("Use UP/DOWN to choose an action.");
            } else if (key == sk_Down) {
                menu_selection = (menu_selection + 1) % 5;
                show_home("Use UP/DOWN to choose an action.");
            } else if (key == sk_Enter) {
                switch (menu_selection) {
                    case 0: start_request(false); break;
                    case 1: start_request(true); break;
                    case 2:
                        if (answer_len) {
                            rebuild_reader_lines();
                            reader_scroll = 0;
                            reader_mode = true;
                            render_reader();
                        } else show_home("No answer yet. Ask Duck.ai first.");
                        break;
                    case 3:
                        if (link_verified && send_serial_line("NEW_CHAT"))
                            show_home("Starting a fresh Duck.ai chat...");
                        else show_home("Connect the web app before starting a chat.");
                        break;
                    case 4:
                        show_home(link_verified ? "USB connection verified." :
                            (serial_ready ? "USB open; handshake pending." :
                             "USB is not connected."));
                        break;
                }
            }
        }
    }

    if (serial_ready) srl_Close(&serial_device);
    usb_Cleanup();
    clear_screen();
    return 0;
}
