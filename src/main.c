/*
 * Calc2Computer - TI-84 Plus CE client
 * CE C SDK / CEdev
 *
 * 9600 baud, newline-terminated serial protocol.
 * Handshake: CALC_HELLO -> APP_HELLO -> CALC_CONFIRM -> APP_ACK.
 * Only APP_ACK marks the link as fully connected.
 * Q|question / S|search; answer: A_BEGIN, A_DATA|..., A_END.
 * A_DATA escapes: ~~ = '~', ~n = newline.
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
#define READER_LINE_MAX   120
#define READER_WIDTH      48
#define READER_ROWS       25

static srl_device_t serial_device;
static uint8_t srl_buffer[SRL_BUFFER_SIZE];
static volatile bool configure_pending = false;
static volatile bool disconnect_pending = false;
static bool serial_ready = false;       /* srl_Open succeeded */
static bool link_verified = false;      /* full two-way handshake completed */

static char serial_line[SERIAL_LINE_SIZE];
static unsigned serial_line_len = 0;
static char answer[ANSWER_MAX + 1];
static unsigned answer_len = 0;
static bool receiving_answer = false;
static bool reader_mode = false;
static char reader_lines[READER_LINE_MAX][READER_WIDTH + 1];
static unsigned reader_line_count = 0;
static unsigned reader_scroll = 0;

/* CE OS scan-code map used by the previous working input implementation. */
static const char key_chars[] =
    "\0\0\0\0\0\0\0\0\0\0\"WRMH\0\0?[VQLG\0\0:ZUPKFC\0 YTOJEB\0\0 XSNIDA\0\0\0\0\0\0\0\0";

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

/* Clear the whole text row before drawing. This prevents stale trailing
 * characters from previous, longer labels from appearing to float. */
static void screen_line(unsigned row, const char *text) {
    os_SetCursorPos(row, 0);
    os_PutStrFull("                                                ");
    os_SetCursorPos(row, 0);
    if (text) os_PutStrFull(text);
}

static void show_home(const char *status) {
    os_ClrHome();
    screen_line(0, "CALC2COMPUTER / TI-84 CE");
    if (link_verified) screen_line(2, "LINK: VERIFIED BOTH WAYS");
    else if (serial_ready) screen_line(2, "USB: OPEN - VERIFYING");
    else screen_line(2, "USB: WAITING FOR COMPUTER");
    screen_line(4, status ? status : "Ready.");
    screen_line(6, "2ND  - Ask Duck.ai");
    screen_line(8, "ALPHA - Web search");
    screen_line(10, "ENTER - Open reader");
    screen_line(12, "UP/DOWN - Scroll reader");
    screen_line(14, "CLEAR - Exit program");
    screen_line(16, "Open Calc2Computer web app.");
    screen_line(18, "Select this USB device there.");
}

static void rebuild_reader_lines(void) {
    unsigned pos = 0;
    reader_line_count = 0;
    while (pos < answer_len && reader_line_count < READER_LINE_MAX) {
        unsigned start = pos;
        unsigned end = pos;
        unsigned last_space = (unsigned)-1;
        while (end < answer_len && answer[end] != '\n' && end - start < READER_WIDTH) {
            if (answer[end] == ' ') last_space = end;
            end++;
        }
        if (end < answer_len && answer[end] != '\n' && end - start == READER_WIDTH &&
            last_space != (unsigned)-1 && last_space > start) end = last_space;

        unsigned length = end - start;
        if (length > READER_WIDTH) length = READER_WIDTH;
        memcpy(reader_lines[reader_line_count], answer + start, length);
        reader_lines[reader_line_count][length] = '\0';
        reader_line_count++;
        pos = end;
        while (pos < answer_len && answer[pos] == ' ') pos++;
        if (pos < answer_len && answer[pos] == '\n') pos++;
    }
    if (reader_line_count == 0) {
        strcpy(reader_lines[0], "No answer text received.");
        reader_line_count = 1;
    }
    if (reader_scroll >= reader_line_count) reader_scroll = reader_line_count - 1;
}

static void render_reader(void) {
    unsigned i;
    char page_info[40];
    os_ClrHome();
    screen_line(0, "CALC2COMPUTER READER");
    for (i = 0; i < READER_ROWS; i++) {
        unsigned line_index = reader_scroll + i;
        screen_line(i + 1, line_index < reader_line_count ? reader_lines[line_index] : "");
    }
    screen_line(27, "2ND: HOME   CLEAR: EXIT");
    sprintf(page_info, "PAGE %u/%u  %u CHARS",
            reader_scroll / READER_ROWS + 1,
            (reader_line_count + READER_ROWS - 1) / READER_ROWS,
            answer_len);
    screen_line(29, page_info);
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
        } else append_answer_char(*payload++);
    }
}

static void handle_serial_line(const char *line) {
    if (strcmp(line, "APP_HELLO") == 0 && serial_ready) {
        if (send_serial_line("CALC_CONFIRM")) show_home("Computer replied. Confirming link...");
    } else if (strcmp(line, "APP_ACK") == 0 && serial_ready) {
        link_verified = true;
        show_home("Two-way connection verified!");
    } else if (strcmp(line, "A_BEGIN") == 0) {
        answer_len = 0;
        answer[0] = '\0';
        receiving_answer = true;
        reader_mode = false;
        show_home("Receiving answer...");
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
        show_home("Serial read error. Reconnect.");
        return;
    }
    for (i = 0; i < count; i++) {
        char c = incoming[i];
        if (c == '\r') continue;
        if (c == '\n') {
            serial_line[serial_line_len] = '\0';
            if (serial_line_len) handle_serial_line(serial_line);
            serial_line_len = 0;
        } else if (serial_line_len < sizeof(serial_line) - 1) {
            serial_line[serial_line_len++] = c;
        } else serial_line_len = 0;
    }
}

static void draw_input(const char *prompt, const char *value) {
    os_ClrHome();
    screen_line(0, "CALC2COMPUTER INPUT");
    screen_line(3, prompt);
    screen_line(6, "> ");
    screen_line(7, value);
    screen_line(12, "ENTER: SEND");
    screen_line(14, "DEL: BACKSPACE");
    screen_line(16, "CLEAR: CANCEL");
}

static bool get_text_input(const char *prompt, char *out, unsigned max_len) {
    unsigned length = 0;
    uint8_t key;
    out[0] = '\0';
    draw_input(prompt, out);
    while (1) {
        usb_HandleEvents();
        if (serial_ready) poll_serial();
        key = os_GetCSC();
        if (key == sk_Enter) break;
        if (key == sk_Clear) return false;
        if (key == sk_Del) {
            if (length) out[--length] = '\0';
            draw_input(prompt, out);
            continue;
        }
        if (key < sizeof(key_chars) - 1 && key_chars[key] && length < max_len) {
            out[length++] = key_chars[key];
            out[length] = '\0';
            draw_input(prompt, out);
        }
    }
    return length > 0;
}

static void start_question(bool is_search) {
    char question[QUESTION_MAX + 1];
    char command[TX_LINE_SIZE];
    if (!link_verified) {
        show_home("Wait for verified computer link.");
        return;
    }
    if (!get_text_input(is_search ? "WEB SEARCH QUERY:" : "ASK DUCK.AI:", question, QUESTION_MAX)) {
        show_home("Input cancelled.");
        return;
    }
    sprintf(command, "%s|%s", is_search ? "S" : "Q", question);
    if (send_serial_line(command)) show_home(is_search ? "Search sent to computer." : "Question sent. Waiting for AI...");
    else show_home("Could not send. Check USB link.");
}

int main(void) {
    uint8_t key;
    os_FontSelect(os_SmallFont);
    os_ClrHome();
    screen_line(0, "CALC2COMPUTER");
    screen_line(2, "Initializing USB...");

    {
        usb_error_t error = usb_Init(handle_usb_event, NULL,
            srl_GetCDCStandardDescriptors(), USB_DEFAULT_INIT_FLAGS);
        if (error != USB_SUCCESS) {
            os_ClrHome();
            screen_line(0, "USB INIT FAILED");
            screen_line(2, "Check CEdev libraries.");
            while (os_GetCSC() != sk_Clear) usb_HandleEvents();
            usb_Cleanup();
            return 1;
        }
    }

    show_home("Waiting for web app...");
    while (1) {
        usb_HandleEvents();
        if (configure_pending && !serial_ready) {
            usb_device_t host;
            srl_error_t error;
            configure_pending = false;
            host = usb_FindDevice(NULL, NULL, USB_SKIP_HUBS);
            if (host) {
                error = srl_Open(&serial_device, host, srl_buffer, sizeof(srl_buffer), SRL_INTERFACE_ANY, SERIAL_BAUD);
                if (error == SRL_SUCCESS) {
                    serial_ready = true;
                    link_verified = false;
                    show_home("USB open. Verifying both ways...");
                    send_serial_line("CALC_HELLO");
                } else {
                    char message[48];
                    sprintf(message, "Serial open error: %d", error);
                    show_home(message);
                }
            } else show_home("USB host not found. Replug.");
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
        if (key == sk_Clear) break;
        if (reader_mode) {
            if (key == sk_Up && reader_scroll > 0) { reader_scroll--; render_reader(); }
            else if (key == sk_Down && reader_scroll + READER_ROWS < reader_line_count) { reader_scroll++; render_reader(); }
            else if (key == sk_2nd) { reader_mode = false; show_home("Reader closed."); }
        } else if (key == sk_2nd) start_question(false);
        else if (key == sk_Alpha) start_question(true);
        else if (key == sk_Enter && answer_len) {
            rebuild_reader_lines();
            reader_scroll = 0;
            reader_mode = true;
            render_reader();
        }
    }
    if (serial_ready) srl_Close(&serial_device);
    usb_Cleanup();
    os_ClrHome();
    return 0;
}
