# Importing tasks from CSV

You can move tasks from spreadsheets or other tools by importing a CSV file.

## Preparing the file

The first row must contain column names. Nimbus recognises `Title`, `Description`, `Assignee` (email), `Due date`, `Status`, `Priority` and `Tags`. Other columns can be mapped to custom fields during the import. Save the file as UTF-8 to keep accents and non-Latin characters.

## Running the import

Open a project, choose **More > Import > CSV**, upload the file and map the columns. A preview shows the first 20 rows. Imports are limited to 10,000 rows and 20 MB per file.

## Dates and errors

Dates must be in `YYYY-MM-DD` or `DD/MM/YYYY` format; pick the format in the preview. Rows with errors are skipped and listed in a downloadable error report, so you can fix them and import only those rows again.

## Importing from other tools

Direct importers exist for Trello, Asana and Jira under **More > Import**. They keep comments and attachments, which a CSV import cannot.
