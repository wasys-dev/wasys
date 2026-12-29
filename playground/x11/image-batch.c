// SPDX-License-Identifier: MIT
// GIMP 2.10 batch procedures, using the public libgimp API.
#include <libgimp/gimp.h>
#include <stdio.h>
#include <string.h>

static void query(void) {
    static const GimpParamDef args[] = {
        {GIMP_PDB_INT32, "run-mode", "Run mode"},
        {GIMP_PDB_STRING, "command", "image or quit"}
    };
    gimp_install_procedure("plug-in-wasys-image", "Image smoke test", "Check an RGB image",
                           "Wasys", "Wasys", "2026", NULL, NULL, GIMP_PLUGIN,
                           G_N_ELEMENTS(args), 0, args, NULL);
}

static gint32 single_layer(gint32 image) {
    gint count = 0;
    gint *layers = gimp_image_get_layers(image, &count);
    gint32 layer = layers && count == 1 ? layers[0] : -1;
    g_free(layers);
    return layer;
}

static gint read_pixel(gint32 layer, gint x, gint y, guchar out[4]) {
    gint channels = 0;
    guchar *pixel = gimp_drawable_get_pixel(layer, x, y, &channels);
    if (pixel && (channels == 3 || channels == 4))
        memcpy(out, pixel, channels);
    else
        channels = 0;
    g_free(pixel);
    return channels;
}

static gboolean check_xcf(void) {
    const gchar *source = "/usr/local/share/wasys/source.png";
    const gchar *saved = "/tmp/wasys-edited.xcf";
    gint32 image = -1, reopened = -1, layer;
    gint width, height, channels;
    guchar before[4] = {0}, control[4] = {0}, edit[4] = {19, 117, 209, 255};
    guchar readback[4] = {0}, control_back[4] = {0};
    gboolean ok = FALSE;

    /* The PNG handler reads the file from the Linux filesystem. */
    const char *stage = "png-load";
    remove(saved);
    image = gimp_file_load(GIMP_RUN_NONINTERACTIVE, source, source);
    if (image < 0) goto done;
    stage = "edit";
    width = gimp_image_width(image);
    height = gimp_image_height(image);
    if (width < 12 || height < 12) goto done;
    if (gimp_image_base_type(image) != GIMP_RGB && !gimp_image_convert_rgb(image)) goto done;
    layer = single_layer(image);
    if (layer < 0) goto done;
    channels = read_pixel(layer, 4, 5, before);
    if (!channels || read_pixel(layer, width / 2, height / 2, control) != channels) goto done;
    if (!memcmp(before, edit, channels)) goto done;
    if (!gimp_drawable_set_pixel(layer, 4, 5, channels, edit)) goto done;
    stage = "save";
    if (!gimp_file_save(GIMP_RUN_NONINTERACTIVE, image, layer, saved, saved)) goto done;
    if (!gimp_image_delete(image)) goto done;
    image = -1;

    /* Reopen the saved XCF, after deleting the original in-memory image. */
    stage = "reopen";
    reopened = gimp_file_load(GIMP_RUN_NONINTERACTIVE, saved, saved);
    if (reopened < 0 || gimp_image_width(reopened) != width ||
        gimp_image_height(reopened) != height) goto done;
    stage = "compare";
    layer = single_layer(reopened);
    if (layer < 0 || read_pixel(layer, 4, 5, readback) != channels ||
        read_pixel(layer, width / 2, height / 2, control_back) != channels ||
        memcmp(readback, edit, channels) || memcmp(control_back, control, channels)) goto done;
    ok = TRUE;

done:
    if (image >= 0 && !gimp_image_delete(image)) ok = FALSE;
    if (reopened >= 0 && !gimp_image_delete(reopened)) ok = FALSE;
    remove(saved);
    if (ok)
        fprintf(stderr, "GIMP_XCF=%dx%d RGB=%u,%u,%u CONTROL_OK REOPENED\n", width, height,
                (unsigned)readback[0], (unsigned)readback[1], (unsigned)readback[2]);
    else
        fprintf(stderr, "GIMP_XCF_FAILED stage=%s\n", stage);
    return ok;
}

static void run(const gchar *name, gint argc, const GimpParam *argv, gint *n, GimpParam **ret) {
    static GimpParam status;
    (void)name;
    *ret = &status;
    *n = 1;
    status.type = GIMP_PDB_STATUS;
    status.data.d_status = GIMP_PDB_EXECUTION_ERROR;
    if (argc != 2 || !argv[1].data.d_string) return;
    if (!strcmp(argv[1].data.d_string, "quit")) {
        gint count;
        GimpParam *reply = gimp_run_procedure("gimp-quit", &count, GIMP_PDB_INT32, 1, GIMP_PDB_END);
        if (reply && count > 0 && reply[0].type == GIMP_PDB_STATUS &&
            reply[0].data.d_status == GIMP_PDB_SUCCESS)
            status.data.d_status = GIMP_PDB_SUCCESS;
        else
            fputs("GIMP_QUIT_FAILED\n", stderr);
        if (reply) gimp_destroy_params(reply, count);
        return;
    }
    if (strcmp(argv[1].data.d_string, "image")) return;
    gint32 image = gimp_image_new(64, 48, GIMP_RGB);
    if (image < 0) return;
    const gint width = gimp_image_width(image);
    const gint height = gimp_image_height(image);
    gint32 layer = gimp_layer_new(image, "demo", width, height, GIMP_RGB_IMAGE, 100, GIMP_LAYER_MODE_NORMAL);
    guchar rgb[3] = {19, 117, 209};
    gint channels = 0;
    guchar *pixel = NULL;
    if (layer >= 0 && gimp_image_insert_layer(image, layer, -1, 0) &&
        gimp_drawable_set_pixel(layer, 4, 5, 3, rgb))
        pixel = gimp_drawable_get_pixel(layer, 4, 5, &channels);
    guchar readback[3] = {0, 0, 0};
    if (pixel && channels == 3) memcpy(readback, pixel, sizeof readback);
    const gboolean matches = pixel && channels == 3 && !memcmp(readback, rgb, sizeof rgb);
    g_free(pixel);
    if (gimp_image_delete(image) && width == 64 && height == 48 && matches) {
        fprintf(stderr, "GIMP_IMAGE=%dx%d RGB=%u,%u,%u DELETED\n", width, height,
                (unsigned)readback[0], (unsigned)readback[1], (unsigned)readback[2]);
        if (check_xcf()) status.data.d_status = GIMP_PDB_SUCCESS;
    }
}

const GimpPlugInInfo PLUG_IN_INFO = {NULL, NULL, query, run};
MAIN()
