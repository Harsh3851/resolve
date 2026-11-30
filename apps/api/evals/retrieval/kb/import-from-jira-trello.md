# Importing from Jira, Trello and Asana

Direct importers move whole projects from other tools, including comments and attachments.

## Running an importer

Open **Projects > New > Import from another tool**, choose Jira, Trello or Asana and sign in to that tool when asked. Select the boards or projects to bring over; each becomes a Nimbus project.

## How fields are mapped

Statuses become Nimbus statuses, assignees are matched by email, labels become tags, and custom fields become Nimbus custom fields. Users who are not yet members are invited as guests.

## Large imports

Imports run in the background and you get an email when they finish. Projects with more than 50 000 issues should be split; contact support for help with very large Jira instances.
